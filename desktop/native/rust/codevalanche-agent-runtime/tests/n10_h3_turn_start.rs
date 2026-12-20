//! n10 H3.1 (MANDAT-FINAL, H3): the trace of a turn's start, from its
//! admission to the moment its CLI process starts, step by step; and the
//! app's part of that time over 20 starts with a fake CLI (the real CLI's own
//! start is measured on the PC build, at the speed guard, 10.5).
//! Needs FN3_TEST_ROOT.
include!("support/run_runtime.rs");

use codevalanche_agent_runtime::runtime::turn_start_trace;

/// A fake CLI: its "process" starts at once (as a real actor reports after
/// its spawn), answers, and ends.
struct SpawningActor;
impl ActorFactory for SpawningActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.process_started();
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Answer from fixture"}})).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

/// The fixture's journals mint the same run ids, and the start registry is
/// one per process: the tests of this file run one at a time.
fn serial() -> std::sync::MutexGuard<'static, ()> {
    static SERIAL: Mutex<()> = Mutex::new(());
    SERIAL.lock().unwrap_or_else(|p| p.into_inner())
}

fn trace_lines() -> Arc<Mutex<Vec<String>>> {
    static LINES: std::sync::OnceLock<Arc<Mutex<Vec<String>>>> = std::sync::OnceLock::new();
    LINES
        .get_or_init(|| {
            let lines = Arc::new(Mutex::new(vec![]));
            let sink = lines.clone();
            run_trace::install(Arc::new(move |line: &str| sink.lock().unwrap().push(line.to_owned())));
            lines
        })
        .clone()
}

/// The steps every start through the runtime passes, in order.
const STEPS: [&str; 14] = [
    "conversation_resolved",
    "admission_locked",
    "replay_checked",
    "busy_and_queue_checked",
    "reserved",
    "run_started_written",
    "execute_requested",
    "limits_checked",
    "worker_dispatched",
    "worker_running",
    "material_prepared",
    "launch_planned",
    "actor_launching",
    turn_start_trace::PROCESS_STARTED,
];

#[test]
fn n10_h3_01_turn_start_trace_has_all_steps() {
    let _serial = serial();
    let lines = trace_lines();
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(SpawningActor), false);
    rt.execute(&ctx, &run).unwrap();
    let settled = wait_settled(&rt, &ctx, &run);
    assert!(settled.publication_error.is_none(), "{settled:?}");
    let timing = turn_start_trace::timing(&run).expect("the start's timing");
    let steps: Vec<&str> = timing["steps"].as_array().unwrap().iter().map(|s| s["step"].as_str().unwrap()).collect();
    let mut at = 0;
    for wanted in STEPS {
        let found = steps[at..].iter().position(|s| *s == wanted).map(|i| i + at);
        assert!(found.is_some(), "step {wanted} missing or out of order: {steps:?}");
        at = found.unwrap() + 1;
    }
    for row in timing["steps"].as_array().unwrap() {
        assert!(row["ms"].is_u64() && row["atMs"].is_u64(), "every step has a time: {row}");
    }
    assert!(timing["slowest"].is_string() && timing["totalMs"].is_u64(), "{timing}");
    assert_eq!(timing["outcome"], "started");
    // The same line is in the run trace, once.
    let written: Vec<String> = lines
        .lock()
        .unwrap()
        .iter()
        .filter(|l| l.contains("\"turn_start.timing\"") && l.contains(&run))
        .cloned()
        .collect();
    assert_eq!(written.len(), 1, "{written:?}");
    let line: Value = serde_json::from_str(written[0].trim()).unwrap();
    assert_eq!(line["runId"], run.as_str());
    assert_eq!(line["steps"], timing["steps"]);
}

#[test]
fn n10_h3_01b_a_start_that_fails_before_its_process_is_named_too() {
    struct RefusingActor;
    impl ActorFactory for RefusingActor {
        fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
            Err(AgentError::new(500, "fixture_spawn_refused", "fixture_spawn_refused"))
        }
    }
    let _serial = serial();
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(RefusingActor), false);
    rt.execute(&ctx, &run).unwrap();
    wait_settled(&rt, &ctx, &run);
    let timing = turn_start_trace::timing(&run).expect("a failed start is timed too");
    assert_eq!(timing["outcome"], "ended_before_process", "{timing}");
    assert_eq!(timing["steps"].as_array().unwrap().last().unwrap()["step"], "failed_before_process");
}

/// RV5 C1 (review of H3-1): a refused admission on a thread (here the
/// non-route admit, as the Coordinator, recovery and the harness turns call
/// it) never lends its clock to the next start on that thread. RV5's probe.
#[test]
fn n10_h3_01c_a_refused_admission_lends_no_clock_to_the_next_start() {
    let _serial = serial();
    let (temp, rt, ctx, first, _) = execution_fixture(Arc::new(SpawningActor), false);
    rt.execute(&ctx, &first).unwrap();
    wait_settled(&rt, &ctx, &first);
    assert!(rt.admit(&ctx, &json!({"action":"start_run","workspace":{"id":""},"goal":"x"})).is_err());
    std::thread::sleep(std::time::Duration::from_millis(1500));
    let mut ctx2 = ctx.clone();
    ctx2.request_id = "request_rv5".into();
    let run = rt
        .admit(&ctx2, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conv_rv5"},"goal":"Prompt","acceptedPrompt":"Prompt","serverRunId":"run_rv5"}))
        .unwrap()
        .run_id;
    rt.request_tool(&ctx2, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    rt.execute(&ctx2, &run).unwrap();
    wait_settled(&rt, &ctx2, &run);
    let timing = turn_start_trace::timing(&run).expect("timing");
    assert!(timing["totalMs"].as_u64().unwrap() < 1000, "stale clock from the refused admission: {timing}");
}

/// H3.1 / K14: the app's part of a start, median of 20, with a fake CLI,
/// on a journal that already holds 300 finished runs (the start path reads
/// the journal's runs; an empty journal would hide that cost).
#[test]
fn n10_h3_02_turn_start_median_under_2s() {
    let _serial = serial();
    let (temp, rt, ctx, first, _) = execution_fixture(Arc::new(SpawningActor), false);
    rt.execute(&ctx, &first).unwrap();
    wait_settled(&rt, &ctx, &first);
    let start = |conversation: &str| -> String {
        let mut ctx = ctx.clone();
        ctx.request_id = format!("request_{conversation}");
        let ctx = &ctx;
        let run = rt
            .admit(ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":conversation},"goal":"Prompt","acceptedPrompt":"Prompt","serverRunId":format!("run_{conversation}")}))
            .unwrap()
            .run_id;
        rt.request_tool(ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
        rt.execute(ctx, &run).unwrap();
        wait_settled(&rt, ctx, &run);
        run
    };
    for i in 0..300 {
        start(&format!("conversation_history_{i}"));
    }
    let measured: Vec<Value> = (0..20).map(|i| turn_start_trace::timing(&start(&format!("conversation_measured_{i}"))).unwrap()).collect();
    let table = turn_start_trace::medians(&measured);
    println!("n10_h3_02 table: {}", serde_json::to_string_pretty(&table).unwrap());
    assert_eq!(table["starts"], 20);
    let median = table["medianTotalMs"].as_u64().unwrap();
    assert!(median <= 2_000, "the app's part of a start, median of 20: {median} ms; {table}");
}

/// Native runtime with the actual journal and durable Send, and with fixture
/// implementations of the conversation owner, model, planner and actor.
#[test]
#[ignore = "manual Windows timing gate; run without competing builds"]
fn b2_fifty_consecutive_durable_sends() {
    let _serial = serial();
    let (temp, rt, ctx, seed, _) = execution_fixture(Arc::new(SpawningActor), false);
    rt.execute(&ctx, &seed).unwrap();
    assert!(wait_settled(&rt, &ctx, &seed).publication_error.is_none());

    let mut measurements = Vec::new();
    for ordinal in 1..=50 {
        let run = format!("run_b2_{ordinal}");
        let conversation = format!("conv_b2_{ordinal}");
        let request = json!({
            "action": "start_run",
            "serverRunId": run,
            "admissionKey": format!("send_b2_{ordinal}"),
            "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{}", temp.path().display()), "conversationId": conversation},
            "goal": "Synthetic question",
            "acceptedPrompt": "Synthetic question",
            "send": {"action": "request_tool", "toolCallId": format!("external_{run}"),
                "capabilityId": "external_agent.run", "providerId": "external-agent",
                "toolInput": {"prompt": "Synthetic question", "modelChoice": {
                    "connectionId": "fixture", "driverId": "opaque", "modelId": "opaque", "harnessId": "claude-code"}}}
        });
        let mut ctx = ctx.clone();
        ctx.request_id = format!("request_b2_{ordinal}");
        assert_eq!(rt.admit_owner(&ctx, &request).unwrap().run_id, run);
        let delivery = rt.drive_received_send(&ctx, &run).unwrap();
        assert!(delivery.claim_seq.is_some(), "fixture Send was not claimed");
        let settled = wait_settled(&rt, &ctx, &run);
        assert!(settled.publication_error.is_none(), "{settled:?}");
        let timing = turn_start_trace::timing(&run).expect("Send start timing");
        assert_eq!(timing["outcome"], "started");
        println!("B2 sample={ordinal} {timing}");
        measurements.push(timing);
    }
    let table = turn_start_trace::medians(&measurements);
    println!("B2 summary {table}");
    for i in [0, 49] {
        let step = measurements[i]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["step"] == "execute_requested")
            .unwrap();
        assert!(step["ms"].as_u64().unwrap() < 30, "Send #{}: {step}", i + 1);
    }
    assert!(table["medianTotalMs"].as_u64().unwrap() <= 500, "{table}");
}

#[test]
fn b2_execution_reads_scope_once_before_locking_admission() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountAtAdmission {
        inner: Arc<dyn NativeRunHost>,
        count: Arc<AtomicUsize>,
    }
    impl NativeRunHost for CountAtAdmission {
        fn lock_admission(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
            let _ = self.count.compare_exchange(
                usize::MAX,
                READ_SCOPES.load(Ordering::SeqCst),
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
            self.inner.lock_admission(ctx, scope)
        }
        fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
            self.inner.reserve(ctx, request)
        }
        fn recover(&self, ctx: &AgentContext, scope: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> {
            self.inner.recover(ctx, scope, binding)
        }
        fn retained_handoff(&self, ctx: &AgentContext, previous: &dyn RunReservation, next: &dyn RunReservation) -> AgentResult<Box<dyn parked::RetainedHandoffAuthority>> {
            self.inner.retained_handoff(ctx, previous, next)
        }
    }

    let _serial = serial();
    let count = Arc::new(AtomicUsize::new(0));
    let (_temp, rt, ctx, run, _) = execution_fixture_with_host(Arc::new(SpawningActor), false, |inner| {
        Arc::new(CountAtAdmission { inner, count: count.clone() })
    });
    let before = READ_SCOPES.load(Ordering::SeqCst);
    count.store(usize::MAX, Ordering::SeqCst);
    rt.execute(&ctx, &run).unwrap();
    assert!(wait_settled(&rt, &ctx, &run).publication_error.is_none());
    assert_eq!(count.load(Ordering::SeqCst) - before, 1);
}
