//! The first terminal projection on the public native Send stream.
include!("support/run_runtime.rs");

use codevalanche_agent_runtime::{
    http::{
        runs::{
            execution::{ExecutionStream, RunStreamAnswer},
            service::RunsService,
        },
        AgentRequest, RequestLease,
    },
    sse::native::{ObservationIdentity, StreamRead},
    workspace::BodyState,
};
use std::{
    sync::{atomic::AtomicBool, mpsc},
    time::{Duration, Instant},
};

// The real Windows journal flushes the event and its signed anchor before publishing.
const DEADLINE: Duration = Duration::from_secs(40);

struct LocalLease;
impl RequestLease for LocalLease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
impl ObservationIdentity for LocalLease {
    fn revoked(&self) -> bool {
        false
    }
}

struct GatedActor {
    release: Mutex<Option<mpsc::Receiver<()>>>,
    failure: Option<&'static str>,
}

impl ActorFactory for GatedActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let release = self.release.lock().unwrap().take().expect("one local actor");
        let failure = self.failure;
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.turn_input_written();
            resources
                .sink
                .turn_input_accepted(&["fixture-session", "terminal-turn"])
                .unwrap();
            if release.recv_timeout(DEADLINE).is_ok() {
                resources
                    .sink
                    .commit(json!({"type":"stdout","content":{
                        "format":"codevalanche.assistant_delta.v1","text":"Ready"
                    }}))
                    .unwrap();
                done.send(ActorCompletion {
                    closure_confirmed: true,
                    answered_at_stop: false,
                    failure: failure.map(str::to_owned),
                })
                .unwrap();
            }
        });
        Ok(RunningActor { handle, completion })
    }
}

fn packet_through(
    stream: &mut ExecutionStream,
    expected: &str,
    reached: impl Fn(&str, &Value) -> bool,
) -> Vec<(String, Value)> {
    let deadline = Instant::now() + DEADLINE;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or_else(|| panic!("Send deadline while waiting for {expected}"));
        let bytes = match stream.recv_timeout(remaining).expect("read Send") {
            StreamRead::Frame(bytes) => bytes,
            StreamRead::Pending => panic!("Send deadline while waiting for {expected}"),
            StreamRead::Closed => panic!("Send closed before {expected}"),
        };
        let packet: Vec<(String, Value)> = std::str::from_utf8(&bytes)
            .unwrap()
            .split_terminator("\n\n")
            .map(|frame| {
                let (name, data) = frame
                    .strip_prefix("event: ")
                    .unwrap()
                    .split_once("\ndata: ")
                    .unwrap();
                (name.to_owned(), serde_json::from_str(data).unwrap())
            })
            .collect();
        if let Some((name, data)) = packet
            .iter()
            .find(|(name, _)| name == "error" || name == "lagged")
        {
            panic!("unexpected Send frame {name}: {data}");
        }
        if packet.iter().any(|(name, value)| reached(name, value)) {
            return packet;
        }
    }
}

#[test]
fn send_publishes_the_committed_terminal_decision_before_final_response() {
    assert_send_terminal_outcome(None, "run.finished", "finished", "succeeded");
    assert_send_terminal_outcome(Some("codex_native_turn_failed"), "run.failed", "failed", "failed");
}

#[test]
fn send_completion_does_not_wait_for_the_status_poll() {
    let mut elapsed: Vec<_> = (0..5)
        .map(|_| {
            assert_send_terminal_outcome(None, "run.finished", "finished", "succeeded").as_micros()
        })
        .collect();
    elapsed.sort_unstable();
    let worst = elapsed[elapsed.len() - 1];
    eprintln!("B3_SEND_COMPLETION terminal_to_prepared_us={elapsed:?}");
    assert!(
        worst < 30_000,
        "Send completion took {worst} µs after terminal delivery"
    );
}

fn assert_send_terminal_outcome(
    failure: Option<&'static str>,
    terminal_event: &str,
    status: &str,
    outcome: &str,
) -> Duration {
    let temp =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"))
            .unwrap();
    let now = "2026-10-29T00:00:00.000Z";
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().join("projects"),
            home_dir: temp.path().join("home"),
            profile_dir: temp.path().join("profile"),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "fixture-terminal-send".into(),
        now: now.into(),
    };
    let registered = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Terminal Send fixture"}),
    )
    .unwrap();
    let workspace = &registered["workspace"];
    let root = workspace["rootDir"].as_str().unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-user".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let (release_actor, wait_actor) = mpsc::channel();
    let mut services = fixture_services(std::path::Path::new(root));
    services.actors = Arc::new(GatedActor {
        release: Mutex::new(Some(wait_actor)),
        failure,
    });
    let runtime = NativeRuntime::new(store.clone(), services, Arc::new(RealClock));
    let service = RunsService::new(runtime);
    let choice = json!({"connectionId":"fixture","driverId":"codex","modelId":"fixture-model","harnessId":"codex"});
    let permission =
        json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}});
    let request = AgentRequest {
        method: "POST".into(),
        path: "/api/codevalanche-desktop/agent/runs".into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: [("accept".into(), "text/event-stream".into())]
            .into_iter()
            .collect(),
        cancelled: Arc::new(AtomicBool::new(false)),
        body: BodyState::Json(json!({
            "id":"fixture-terminal-send","incidentId":"fixture-terminal-send","admissionKey":"fixture-terminal-send",
            "acceptedPrompt":"Review the sample.","nativePermission":permission,
            "workspace":{"id":workspace["id"],"rootRef":format!("local:{root}"),"conversationId":"conversation_fixture"},
            "engine":{"selectedModelId":"codex:fixture-model","source":"manual","modelChoice":choice},
            "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent",
                "toolInput":{"workspaceRoot":root,"prompt":"Review the sample.","nativePermission":permission,
                "selectedModelId":"codex:fixture-model","modelChoice":choice,"submittedAt":now}}
        })),
    };
    let (completion_head, prepared) = mpsc::channel();
    let (release_final, wait_final) = mpsc::sync_channel(0);
    let mut stream = match service.dispatch_send_stream(
        &ctx,
        &request,
        &LocalLease,
        Arc::new(LocalLease),
        move |_, _, value| {
            // The terminal is durable here. This callback runs before the
            // completion waiter marks the independently driven stream settled.
            let _ = completion_head.send((value["headSeq"].clone(), Instant::now()));
            let _ = wait_final.recv_timeout(DEADLINE);
        },
    ) {
        RunStreamAnswer::Stream { stream, .. } => stream,
        RunStreamAnswer::Refused(response) => panic!(
            "Send refused {}: {}",
            response.status,
            String::from_utf8_lossy(&response.body)
        ),
    };

    let receipt = packet_through(&mut stream, "the receipt", |name, _| name == "send_receipt");
    assert!(receipt[0].1["receipt"]["received"] == true);
    assert!(receipt[0].1.get("nativeTerminalOutcome").is_none());
    let run = receipt[0].1["runId"].as_str().expect("Send receipt run");
    let read_events = |query_pairs| {
        let read = AgentRequest {
            method: "GET".into(),
            path: format!("/api/codevalanche-desktop/agent/runs/{run}/events"),
            query: Default::default(),
            query_pairs,
            headers: Default::default(),
            cancelled: Arc::new(AtomicBool::new(false)),
            body: BodyState::Absent,
        };
        let response = service.dispatch(&ctx, &read, &LocalLease).expect("GET events");
        assert_eq!(response.status, 200);
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };
    let live = read_events(vec![]);
    assert_eq!(live["state"]["status"], "running");
    assert!(live.get("nativeTerminalOutcome").is_none());
    release_actor
        .send(())
        .expect("release the local actor after receipt");

    let terminal = packet_through(&mut stream, "the terminal event", |name, value| {
        name == "final_response" || name == "agent_event" && value["kind"] == terminal_event
    });
    let terminal_seen = Instant::now();
    assert!(terminal.iter().all(|(name, _)| name != "final_response"));
    let observed = &terminal
        .iter()
        .find(|(name, value)| name == "agent_event" && value["kind"] == terminal_event)
        .expect("terminal event")
        .1;
    let terminal_seq = observed["seq"].as_u64().expect("terminal cursor");
    let durable = store.read_run_for_wire(run).unwrap();
    let head = durable
        .last()
        .expect("durable run events")
        .try_value()
        .unwrap();
    assert!(head["runId"] == run && head["kind"] == terminal_event && head["seq"] == terminal_seq);
    assert!(observed["runId"] == run);
    let (completing, prepared_at) = prepared
        .recv_timeout(DEADLINE)
        .expect("completion prepared with terminal head");
    release_final
        .send(())
        .expect("completion still held while reading the terminal packet");
    let final_packet = packet_through(&mut stream, "the final response", |name, _| {
        name == "final_response" || name == "run_decisions"
    });
    assert!(completing == terminal_seq);
    let final_response = &final_packet
        .iter()
        .find(|(name, _)| name == "final_response")
        .expect("terminal Send envelope")
        .1;
    assert_eq!(final_response["headSeq"], terminal_seq);
    assert_eq!(final_response["state"]["status"], status);
    assert_eq!(final_response["nativeTerminalOutcome"], outcome);

    let full = read_events(vec![]);
    assert_eq!(full["state"], final_response["state"]);
    assert_eq!(full["events"].as_array().unwrap().last().unwrap()["seq"], terminal_seq);
    assert_eq!(full["nativeTerminalOutcome"], outcome);

    let page_query = |after: u64| vec![
        ("afterSeq".into(), after.to_string()),
        ("pageVersion".into(), "1".into()),
        ("pageSize".into(), "1".into()),
    ];
    let incomplete = read_events(page_query(0));
    assert_eq!(incomplete["page"]["complete"], false);
    assert!(incomplete.get("nativeTerminalOutcome").is_none());
    let complete = read_events(page_query(terminal_seq - 1));
    assert_eq!(complete["page"]["complete"], true);
    assert_eq!(complete["page"]["headSeq"], terminal_seq);
    assert_eq!(complete["state"], final_response["state"]);
    assert_eq!(complete["nativeTerminalOutcome"], outcome);

    let mut at_head = page_query(terminal_seq);
    at_head.push(("projection".into(), "control".into()));
    let control = read_events(at_head);
    assert_eq!(control["control"]["revision"]["lastSeq"], terminal_seq);
    assert_eq!(control["control"]["status"], status);
    assert!(control.get("state").is_none());
    assert_eq!(control["nativeTerminalOutcome"], outcome);

    let decisions: Vec<_> = terminal
        .iter()
        .filter(|(name, _)| name == "run_decisions")
        .collect();
    assert_eq!(
        decisions.len(),
        1,
        "terminal decision missing or duplicated at cursor {terminal_seq}"
    );
    let decision = &decisions[0].1;
    assert_eq!(decision["runId"], run);
    assert_eq!(decision["stateSeq"], terminal_seq);
    assert_eq!(decision["decisions"]["status"], status);
    assert!(decision.get("nativeTerminalOutcome").is_none());
    prepared_at.saturating_duration_since(terminal_seen)
}
