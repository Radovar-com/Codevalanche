//! The wakeup's composition ports over a synthetic FN-1/FN-4 profile.
use super::*;
use codevalanche_projects::registry;

fn fixture() -> (tempfile::TempDir, ProjectsContext, Value) {
    let base = std::env::var_os("FN3_TEST_ROOT").map(std::path::PathBuf::from).unwrap_or_else(|| {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.fn3-tools/test-profiles")
    });
    std::fs::create_dir_all(&base).unwrap();
    let temp = tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("workspaces"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    };
    for dir in [&ctx.storage_root, &ctx.profile_dir, &ctx.home_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let manifest = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Queue fixture"})).unwrap()["workspace"].clone();
    (temp, ctx, manifest)
}

#[test]
fn drafts_are_born_with_their_first_message_and_listed_by_fn4() {
    let (_temp, ctx, manifest) = fixture();
    let request = |permission: Option<&str>| DraftConversationRequest {
        idempotency_key: "prompt-queue-draft:pqg_1".into(),
        title: "Fix the build".into(),
        model_id: Some("codex:gpt-5".into()),
        reasoning_effort: Some("high".into()),
        permission_value: permission.map(str::to_owned),
    };
    let id = Fn4QueueDrafts.create(&ctx, &manifest, &request(Some(HARNESS_DEFAULT))).unwrap();
    assert!(id.starts_with("cwc_idem_"), "{id}");
    // Idempotent per key.
    assert_eq!(Fn4QueueDrafts.create(&ctx, &manifest, &request(Some("workspace-write"))).unwrap(), id);
    let row = codevalanche_conversations::conversations::get(&store(&ctx), manifest["id"].as_str().unwrap(), &id).unwrap().unwrap();
    assert_eq!(row["title"], "Fix the build");
    assert_eq!(row["titleSource"], "prompt");
    assert_eq!(row["modelId"], "codex:gpt-5");
    assert_eq!(row["reasoningEffort"], "high");
    assert_eq!(row["permissionMode"], Value::Null, "the harness default launches no permission");
    let listed = Fn4ConversationLister.list(&ctx, &manifest).unwrap();
    assert_eq!(listed, vec![id]);
}

#[test]
fn the_wakeup_session_needs_a_user_and_a_current_jar() {
    let (_temp, ctx, _) = fixture();
    let anonymous = ProjectsContext { owner_id: String::new(), ..ctx.clone() };
    assert_eq!(JarDispatchSession { jar: None }.refusal(&anonymous), Some("authenticated_session_required"));
    assert_eq!(JarDispatchSession { jar: None }.refusal(&ctx), Some("authenticated_session_expired"));
}

#[test]
fn unbound_routes_answer_nothing() {
    let (_temp, ctx, _) = fixture();
    let routes = InProcessRunRoutes::new(None);
    assert!(routes.post(&ctx, "/api/codevalanche-desktop/agent/runs", &json!({})).is_none());
}

// ---------------------------------------------------- an ended session (q_expired_)
//
// A message queued after the person's Codevalanche session ended used to sit
// with no word: the wakeup refused (`authenticated_session_expired`) and
// wrote nothing. It keeps its words and its place, the queue names why it
// waits, and once the person signs in again it leaves once.

mod expired {
    use super::*;
    use crate::proxy::cookies::{SessionAuthority, SessionCookieJar};
    use codevalanche_agent_runtime::workspace::{
        ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
        queue,
        queue_tick::{self, QueueTickPorts},
    };
    use std::sync::Mutex;

    struct Guard;
    impl QueueAdmissionGuard for Guard {}
    struct Owner;
    impl QueueRunOwner for Owner {
        fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
            Ok(Box::new(Guard))
        }
        fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
            Ok(false)
        }
        fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
            Ok(QueueRunStatus::Unknown)
        }
        fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
            Ok(ClaimRecoveryEvidence::Unknown)
        }
        fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
            Ok(true)
        }
        fn wake(&self, _: &Scope<'_>) {}
    }

    /// The runs the server has finished, so a test can let a turn end.
    #[derive(Default)]
    struct Runs {
        finished: Mutex<std::collections::BTreeSet<String>>,
    }
    impl QueueRunOwner for Runs {
        fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
            Ok(Box::new(Guard))
        }
        fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
            Ok(false)
        }
        fn run_status(&self, _: &Scope<'_>, run: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
            Ok(if self.finished.lock().unwrap().contains(run) { QueueRunStatus::Completed } else { QueueRunStatus::Unknown })
        }
        fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
            Ok(ClaimRecoveryEvidence::Unknown)
        }
        fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
            Ok(true)
        }
        fn wake(&self, _: &Scope<'_>) {}
    }

    /// The production session check over a jar the test signs in and out.
    struct Ports {
        session: JarDispatchSession,
        conversations: Vec<String>,
        started: Mutex<Vec<Value>>,
        runs: Arc<Runs>,
    }
    impl QueueTickPorts for Ports {
        fn queue_owner(&self) -> Arc<dyn QueueRunOwner> {
            self.runs.clone()
        }
        fn conversations(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Vec<String>> {
            Ok(self.conversations.clone())
        }
        fn drafts(&self) -> Arc<dyn DraftConversationOwner> {
            Arc::new(Fn4QueueDrafts)
        }
        fn run_worker_active(&self, _: &str) -> bool {
            false
        }
        fn dispatch_refusal(&self, ctx: &ProjectsContext) -> Option<&'static str> {
            self.session.refusal(ctx)
        }
        fn start(&self, _: &ProjectsContext, input: &Value) -> Option<String> {
            let mut started = self.started.lock().unwrap();
            started.push(input.clone());
            Some(format!("run_{}", started.len()))
        }
        fn input(&self, _: &ProjectsContext, _: &str, _: &Value) -> bool {
            true
        }
        fn run(&self, _: &ProjectsContext, _: &str, requested: &dyn Fn()) -> bool {
            requested();
            true
        }
        fn clock(&self) -> queue_tick::Clock {
            Arc::new(|| "2026-10-29T10:00:00.000Z".to_owned())
        }
    }

    const CONVERSATION: &str = "conv-expired";

    fn signed_out() -> (Arc<SessionCookieJar>, Arc<Ports>) {
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
        let ports = Arc::new(Ports {
            session: JarDispatchSession { jar: Some(jar.clone()) },
            conversations: vec![CONVERSATION.to_owned()],
            started: Mutex::default(),
            runs: Arc::default(),
        });
        (jar, ports)
    }
    fn enqueue(ctx: &ProjectsContext, manifest: &Value, id: &str, body: &str) {
        let before = queue::read(ctx, manifest, CONVERSATION).unwrap();
        let payload = json!({"id":id,"conversationId":CONVERSATION,"body":body,"createdAt":"2026-10-29T10:00:00.000Z","attachments":[],
            "modelId":"opaque/model","reasoningEffort":null,"mode":"write",
            "modelChoice":{"connectionId":"conn","driverId":"gemini","modelId":"opaque/model","harnessId":"gemini-cli"}});
        let intent = json!({"kind":"enqueue","conversationId":CONVERSATION,"idempotencyKey":format!("enqueue-{id}"),"priority":"back","payload":payload,
            "expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"]});
        queue::apply(ctx, manifest, CONVERSATION, &intent, &Owner).unwrap();
    }
    fn wake(ctx: &ProjectsContext, ports: &Arc<Ports>) {
        queue_tick::tick(ctx, ports.clone(), "123e4567-e89b-12d3-a456-426614174000", ports.clock(), Box::new(|_: Result<Value, &'static str>| {}));
    }
    fn seen(ctx: &ProjectsContext, manifest: &Value, ports: &Ports) -> Value {
        queue_api(ctx, manifest, ports, None)
    }
    fn queue_api(ctx: &ProjectsContext, manifest: &Value, ports: &Ports, intent: Option<Value>) -> Value {
        use crate::native_composition::{agents::Unbound, agents_owners::Fn4RunConversations};
        use codevalanche_agent_runtime::workspace::{WorkspaceRequest, WorkspaceRuntime, WorkspaceServices};
        let api = WorkspaceRuntime::new(WorkspaceServices {
            conversations: Arc::new(Fn4RunConversations), browser: Arc::new(Unbound), computer: Arc::new(Unbound),
            harness: Arc::new(Unbound), turns: Arc::new(Unbound), queue: ports.runs.clone(),
        }).with_queue_session(Arc::new(JarDispatchSession { jar: ports.session.jar.clone() }));
        let reply = api.dispatch(ctx, WorkspaceRequest {
            method: if intent.is_some() { "POST" } else { "GET" }.into(), workspace_id: manifest["id"].as_str().unwrap().into(), conversation_id: None,
            tail: "prompt-queue".into(), query: BTreeMap::from([("conversationId".into(), CONVERSATION.into())]),
            body: intent.map_or(BodyState::Absent, BodyState::Json), cancelled: Arc::new(AtomicBool::new(false)),
        });
        assert_eq!(reply.status, 200, "{}", reply.body);
        reply.body["snapshot"].clone()
    }
    fn bodies(snapshot: &Value, key: &str) -> Vec<String> {
        snapshot[key].as_array().into_iter().flatten().map(|row| row["payload"]["body"].as_str().unwrap_or("").to_owned()).collect()
    }

    #[test]
    fn q_expired_the_session_refusal_is_the_one_the_queue_names() {
        let (_temp, ctx, _) = fixture();
        let (_jar, ports) = signed_out();
        assert_eq!(ports.session.refusal(&ctx), Some(queue_tick::SESSION_EXPIRED_REFUSAL));
    }

    #[test]
    fn q_expired_a_queued_message_keeps_its_words_and_place_and_the_queue_says_why() {
        let (_temp, ctx, manifest) = fixture();
        let (_jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "Fix the build");
        wake(&ctx, &ports);
        let after = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
        assert!(ports.started.lock().unwrap().is_empty(), "nothing is sent without a session");
        assert_eq!(bodies(&after, "rows"), vec!["Fix the build"], "the message stays, with its words");
        assert_eq!(seen(&ctx, &manifest, &ports)["dispatchPauseReason"], "session_expired", "the screen names why it waits");
        // Another wakeup while still signed out changes nothing.
        wake(&ctx, &ports);
        let again = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
        assert_eq!(again["sequence"], after["sequence"], "an already named pause is not written again");
        assert!(ports.started.lock().unwrap().is_empty());
    }

    #[test]
    fn q_expired_a_message_sent_while_signed_out_joins_the_line_and_holds_nothing() {
        let (_temp, ctx, manifest) = fixture();
        let (_jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "First");
        wake(&ctx, &ports);
        enqueue(&ctx, &manifest, "p2", "Second");
        let after = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
        assert_eq!(bodies(&after, "rows"), vec!["First", "Second"]);
        assert!(after["rows"].as_array().unwrap().iter().all(|row| row["held"] != true), "nothing is held behind the new message");
        assert_eq!(seen(&ctx, &manifest, &ports)["dispatchPauseReason"], "session_expired", "still waiting for the sign-in");
    }

    #[test]
    fn q_expired_after_signing_in_again_the_message_leaves_once() {
        let (_temp, ctx, manifest) = fixture();
        let (jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "Fix the build");
        wake(&ctx, &ports);
        jar.adopt("account-session", None);
        wake(&ctx, &ports);
        let started = ports.started.lock().unwrap().clone();
        assert_eq!(started.len(), 1, "sent once");
        assert_eq!(started[0]["prompt"], "Fix the build");
        let after = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
        assert_ne!(after["dispatchPaused"], true);
        assert!(bodies(&after, "rows").is_empty(), "it left the line");
        assert_eq!(bodies(&after, "claims"), vec!["Fix the build"], "under one claim");
        enqueue(&ctx, &manifest, "p2", "Next");
        jar.clear();
        assert_ne!(seen(&ctx, &manifest, &ports)["dispatchPaused"], true, "the existing claim has its own run state");
    }

    #[test]
    fn q_expired_a_stop_pressed_while_signed_out_stays_a_stop_after_sign_in() {
        let (_temp, ctx, manifest) = fixture();
        let (jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "Fix the build");
        wake(&ctx, &ports);
        let before = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
        let stop = json!({"kind":"pause","conversationId":CONVERSATION,"idempotencyKey":"background-session-expired:old-key",
            "expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"]});
        assert_eq!(queue_api(&ctx, &manifest, &ports, Some(stop))["dispatchPauseReason"], "stopped");
        assert_eq!(seen(&ctx, &manifest, &ports)["dispatchPauseReason"], "stopped");
        jar.adopt("account-session", None);
        wake(&ctx, &ports);
        assert!(ports.started.lock().unwrap().is_empty(), "the person's Stop is not lifted by signing in");
        assert_eq!(queue::read(&ctx, &manifest, CONVERSATION).unwrap()["dispatchPauseReason"], "stopped");
    }

    #[test]
    fn q_expired_a_signout_in_flight_holds_dispatch_and_the_api_uses_the_same_session() {
        let (_temp, ctx, manifest) = fixture();
        let (jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "First");
        jar.adopt("account-session", None);
        assert_ne!(seen(&ctx, &manifest, &ports)["dispatchPaused"], true);
        let _fence = jar.fence_revocation();
        assert_eq!(seen(&ctx, &manifest, &ports)["dispatchPauseReason"], "session_expired");
        wake(&ctx, &ports);
        assert!(ports.started.lock().unwrap().is_empty());
    }

    /// Astra's audit (4 Dec): .28 reads the queue file with its strict
    /// schema. After an ended session the file must hold nothing .28 refuses:
    /// no pause it does not know, the words and order as they were.
    #[test]
    fn q_expired_4d_the_queue_file_stays_readable_by_the_previous_version() {
        let (_temp, ctx, manifest) = fixture();
        let (_jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "First");
        enqueue(&ctx, &manifest, "p2", "Second");
        wake(&ctx, &ports);
        let file = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
        assert_ne!(file["dispatchPaused"], true, "the file is not paused for a session: {file}");
        assert!(
            !serde_json::to_string(&file).unwrap().contains("session_expired"),
            "the file names nothing the previous version refuses: {file}"
        );
        assert_eq!(bodies(&file, "rows"), vec!["First", "Second"]);
    }

    /// Two messages, the session ends before the wakeup, the app restarts,
    /// the person signs in: both are carried out, in order, each once.
    /// Re-check (4 Dec): the test waits until both turns have finished.
    #[test]
    fn q_expired_4d_two_messages_after_restart_and_sign_in_leave_in_order_once() {
        let (_temp, ctx, manifest) = fixture();
        let (_jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "First");
        enqueue(&ctx, &manifest, "p2", "Second");
        wake(&ctx, &ports);
        assert!(ports.started.lock().unwrap().is_empty());
        // A restart: new ports, a fresh jar, the person signs in.
        let (jar, restarted) = signed_out();
        assert_eq!(seen(&ctx, &manifest, &restarted)["dispatchPauseReason"], "session_expired", "the wait survives the restart");
        jar.adopt("account-session", None);
        let mut admitted = std::collections::BTreeSet::new();
        for _ in 0..6 {
            wake(&ctx, &restarted);
            // The server admits each claim once (a second hand-over carries the
            // same admission key), starts its turn and finishes it.
            let started = restarted.started.lock().unwrap().clone();
            for (index, turn) in started.iter().enumerate() {
                if !admitted.insert(turn["admissionKey"].to_string()) {
                    continue;
                }
                let run = format!("run_{}", index + 1);
                let claim = &turn["queueClaim"];
                let now = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
                let start = json!({"kind":"start_claim","conversationId":CONVERSATION,"idempotencyKey":format!("start-{run}"),
                    "rowId":claim["rowId"],"claimantId":claim["claimantId"],"claimId":claim["claimId"],
                    "serverRunId":run,"serverRunKind":"desktop_agent",
                    "expectedGeneration":now["queueGeneration"],"expectedSequence":now["sequence"]});
                queue::apply(&ctx, &manifest, CONVERSATION, &start, restarted.runs.as_ref()).unwrap();
                restarted.runs.finished.lock().unwrap().insert(run);
            }
        }
        let started = restarted.started.lock().unwrap().clone();
        let order: Vec<_> = started.iter().map(|turn| turn["prompt"].as_str().unwrap()).collect();
        assert_eq!(order, vec!["First", "Second"], "each once, in order: {started:?}");
        let after = seen(&ctx, &manifest, &restarted);
        assert_ne!(after["dispatchPaused"], true, "nothing left to explain once signed in: {after}");
        assert!(bodies(&after, "claims").is_empty(), "both turns ended: {after}");
        assert!(bodies(&after, "rows").is_empty(), "nothing waits any more: {after}");
    }

    fn files_named(root: &std::path::Path, suffix: &str) -> Vec<std::path::PathBuf> {
        let mut found = Vec::new();
        let mut folders = vec![root.to_path_buf()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    folders.push(path);
                } else if path.to_string_lossy().ends_with(suffix) {
                    found.push(path);
                }
            }
        }
        found
    }

    /// A marker left over from an older build may still be locked by Windows.
    /// Neither a queue read nor a wake needs to change it.
    #[cfg(windows)]
    #[test]
    fn q_expired_4d_a_wait_mark_windows_still_holds_does_not_hold_the_message() {
        use std::os::windows::fs::OpenOptionsExt;
        let (temp, ctx, manifest) = fixture();
        let (jar, ports) = signed_out();
        assert_ne!(seen(&ctx, &manifest, &ports)["dispatchPaused"], true, "empty");
        enqueue(&ctx, &manifest, "p1", "Fix the build");
        let files: Vec<_> = files_named(temp.path(), ".json").into_iter().filter(|file| file.parent().is_some_and(|p| p.ends_with("prompt-queues"))).collect();
        let mark = files[0].with_extension("sign-in-wait");
        std::fs::write(&mark, "session_expired").unwrap();
        let _held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&mark).unwrap();
        assert_eq!(seen(&ctx, &manifest, &ports)["dispatchPauseReason"], "session_expired", "even before the wake");
        jar.adopt("account-session", None);
        assert_ne!(seen(&ctx, &manifest, &ports)["dispatchPaused"], true, "sign-in takes effect immediately");
        wake(&ctx, &ports);
        let started = ports.started.lock().unwrap().clone();
        assert_eq!(started.len(), 1, "sent although the mark could not go: {started:?}");
        assert_eq!(started[0]["prompt"], "Fix the build");
    }

    /// Re-check (4 Dec): the build of 4 Dec morning (500d7447cb) wrote the
    /// sign-in wait into the queue file. Such a file is read as not paused,
    /// and once signed in its message leaves.
    #[test]
    fn q_expired_4d_a_queue_paused_for_sign_in_by_500d7447cb_is_lifted() {
        let (temp, ctx, manifest) = fixture();
        let (jar, ports) = signed_out();
        enqueue(&ctx, &manifest, "p1", "Fix the build");
        let files: Vec<_> = files_named(temp.path(), ".json").into_iter().filter(|file| file.parent().is_some_and(|dir| dir.ends_with("prompt-queues"))).collect();
        assert_eq!(files.len(), 1, "{files:?}");
        let mut doc: Value = serde_json::from_slice(&std::fs::read(&files[0]).unwrap()).unwrap();
        doc["dispatchPaused"] = json!(true);
        doc["dispatchPauseReason"] = json!("session_expired");
        std::fs::write(&files[0], serde_json::to_vec_pretty(&doc).unwrap()).unwrap();
        assert_eq!(seen(&ctx, &manifest, &ports)["dispatchPauseReason"], "session_expired");
        let disk: Value = serde_json::from_slice(&std::fs::read(&files[0]).unwrap()).unwrap();
        assert_eq!(disk["dispatchPaused"], false, "GET repaired the durable document");
        assert!(disk.get("dispatchPauseReason").is_none());
        jar.adopt("account-session", None);
        wake(&ctx, &ports);
        let started = ports.started.lock().unwrap().clone();
        assert_eq!(started.len(), 1, "{started:?}");
        assert_eq!(started[0]["prompt"], "Fix the build");
        let file = queue::read(&ctx, &manifest, CONVERSATION).unwrap();
        assert!(!serde_json::to_string(&file).unwrap().contains("session_expired"), "{file}");
    }
}
