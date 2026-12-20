use super::*;

const NOW: u64 = 1_800_000_000_000;
const PRIVATE: &str = "private-99";

fn iso(ms: u64) -> String {
    time::OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000).unwrap()
        .format(&time::format_description::well_known::Rfc3339).unwrap()
}

#[test]
fn different_faults_name_their_stage_operation_cause_and_confidence() {
    let dir = tempfile::tempdir().unwrap();
    let cases = [
        ("panic", json!({"phase":"boot"}), "boot", "initialize", "panic", "confirmed"),
        ("process_exit", process_exit_detail("sidecar", 37), "engine", "sidecar", "unexpected_exit", "confirmed"),
        ("page_process_failed", page_process_detail("render_process_exited",Some("out_of_memory"),None,None), "renderer", "render", "out_of_memory", "confirmed"),
        ("page_process_failed", page_process_detail("gpu_process_exited",None,None,None), "webview", "graphics", "unknown", "unknown"),
        ("main_thread_stall", json!({"running":"terminal.conversation"}), "window", "terminal.conversation", "window_not_responding", "confirmed"),
        ("page_stall", json!({"longTaskMaxMs":20000}), "renderer", "heartbeat", "heartbeat_missing", "confirmed"),
        ("page_recovered", json!({"silentMs":20000,"longTaskMaxMs":18000}), "renderer", "heartbeat", "long_task", "likely"),
        ("engine_link_stall", json!({"stage":"publisher"}), "engine", "publish_state", "lease_expired", "confirmed"),
        ("engine_link_stall", json!({"stage":"listener"}), "engine", "accept_connection", "probe_pending", "confirmed"),
        ("unclean_exit", Value::Null, "process", "shutdown", "unknown", "unknown"),
    ];
    for (reason, detail, stage, operation, cause, confidence) in cases {
        let marker = json!({"startedAtMs": NOW - 5000, "privateMb": 8123});
        let report = build_box(reason, detail, Some(&marker), dir.path(), NOW);
        let d = &report["diagnosis"];
        assert_eq!(d["stage"], stage, "{reason}");
        assert_eq!(d["operation"], operation);
        assert_eq!(d["cause"], cause);
        assert_eq!(d["confidence"], confidence);
        assert!(report.to_string().len() < 2048);
    }
}

#[test]
fn correlate_only_fresh_same_session_steps_and_never_promote_context_to_cause() {
    let dir = tempfile::tempdir().unwrap();
    let marker = json!({"startedAtMs": NOW - 10000});
    let report = || build_box("engine_link_stall", json!({"stage":"listener"}), Some(&marker), dir.path(), NOW);
    let line = |at, run, step| json!({"time":iso(at),"runId":run,"step":step,"traceId":PRIVATE,
        "slowest":"model_reserved","slowestMs":3580,"details":PRIVATE}).to_string() + "\n";
    let trace = dir.path().join("run-trace.log");
    fs::write(&trace, line(NOW - 10001, PRIVATE, "turn_stop.actor_signalled")
        + &line(NOW + 1, PRIVATE, "turn_start.input_written") + "{broken\n").unwrap();
    let base = report();
    assert!(base["diagnosis"]["context"].is_null());
    let mut rows = line(NOW - 5000, PRIVATE, "turn_start.timing");
    fs::write(&trace, &rows).unwrap();
    let first = report();
    assert_eq!(first["diagnosis"]["context"]["operation"], "send");
    assert_eq!(first["diagnosis"]["context"]["slowest"], "model_reserved");
    assert_eq!(first["diagnosis"]["context"]["slowestMs"], 3580);
    rows += &line(NOW - 3200, PRIVATE, "turn_start.input_written");
    rows += &line(NOW - 1200, PRIVATE, "turn_stop.actor_signalled");
    rows += &line(NOW - 100, PRIVATE, PRIVATE);
    fs::write(&trace, &rows).unwrap();
    let stopped = report();
    let d = &stopped["diagnosis"];
    assert_eq!(d["cause"], "probe_pending");
    assert_eq!(d["context"]["operation"], "stop");
    assert_eq!(d["context"]["ageMs"], 1200);
    assert_eq!(d["context"]["afterInputMs"], 2000);
    assert!(!stopped.to_string().contains(PRIVATE));
    rows += &line(NOW - 42, "different", "turn_start.timing");
    fs::write(&trace, rows).unwrap();
    assert_eq!(report()["diagnosis"]["context"]["operation"], "concurrent");
}

#[test]
fn rotation_keeps_both_simultaneous_incidents_and_skips_foreign_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join(BOX_DIR);
    fs::create_dir_all(&root).unwrap();
    let other = root.join("0000-user.json");
    fs::write(&other, PRIVATE).unwrap();
    for at in 100..=112 {
        write_box(dir.path(), &json!({"reason":"panic"}), at);
    }
    assert!(other.exists());
    for stage in ["listener", "publisher"] {
        write_box(dir.path(), &json!({"reason":"engine_link_stall","detail":{"stage":stage}}), NOW);
    }
    let entries: Vec<_> = fs::read_dir(root).unwrap().map(|e| e.unwrap().path()).collect();
    assert_eq!(entries.len(), KEEP + 1);
    assert_eq!(entries.iter().filter(|p| p.to_string_lossy().ends_with("-engine_link_stall.json")).count(), 2);
}

#[test]
fn the_next_launch_links_only_an_unresolved_event_of_the_same_session() {
    let dir = tempfile::tempdir().unwrap();
    let logs = dir.path();
    let session = json!({"startedAtMs": NOW - 80_000,"pid":17,"lastBeatAtMs": NOW - 20_000});
    let save = |reason, at, marker: &Value, detail| {
        let report = build_box(reason, detail, Some(marker), logs, at);
        write_box(logs, &report, at);
    };
    let next = || build_box("unclean_exit", Value::Null, Some(&session), logs, NOW + 100_000);
    save("main_thread_stall", NOW - 30_000, &session, json!({"running":"user_browser.close"}));
    save("panic", NOW - 20_000, &json!({"pid":17,"startedAtMs":NOW-70_000}), json!({}));
    save("engine_link_stall", NOW - 10_000, &json!({"pid":18,"startedAtMs":NOW-80_000}), json!({"stage":"publisher"}));
    let interrupted = next();
    let d = &interrupted["diagnosis"];
    assert_eq!(d["cause"], "unknown");
    assert_eq!(d["prior"]["stage"], "window");
    assert_eq!(d["prior"]["operation"], "user_browser.close");
    assert_eq!(d["prior"]["atMs"], NOW - 30_000);
    save("main_thread_recovered", NOW - 5000, &session, json!({}));
    assert!(next()["diagnosis"]["prior"].is_null());
    save("panic", NOW, &session, panic_detail(PRIVATE, Some("src/native_live_state.rs:417:9"), "native-live-state"));
    let panic = next();
    assert_eq!(panic["diagnosis"]["prior"]["operation"], "publish_state");
    assert_eq!(panic["diagnosis"]["prior"]["cause"], "panic");
    assert!(!panic.to_string().contains(PRIVATE));
}

#[test]
fn known_panic_sites_distinguish_the_publisher_from_a_window_failure() {
    let dir = tempfile::tempdir().unwrap();
    let detail = panic_detail(PRIVATE, Some("src/native_live_state.rs:417:9"), "native-live-state");
    let report = build_box("panic", detail, None, dir.path(), NOW);
    assert_eq!(report["diagnosis"]["stage"], "engine");
    assert_eq!(report["diagnosis"]["operation"], "publish_state");
    assert_eq!(report["diagnosis"]["cause"], "panic");
    let other = panic_detail(PRIVATE, Some("src/window/page_watchdog.rs:211:7"), "main");
    let window = build_box("panic", other, None, dir.path(), NOW);
    assert_eq!(window["diagnosis"]["stage"], "renderer");
    assert_eq!(window["diagnosis"]["operation"], "heartbeat");
}

#[test]
fn stop_transport_and_reply_need_the_same_run_and_trace_in_either_order() {
    let dir = tempfile::tempdir().unwrap();
    let marker = json!({"startedAtMs": NOW - 10000});
    let trace = dir.path().join("run-trace.log");
    let report = || build_box("page_stall", json!({"silentMs":16000}), Some(&marker), dir.path(), NOW);
    let line = |id, step, outcome| json!({"time":iso(NOW-300),"runId":PRIVATE, "traceId":id, "step":step,
        "provider":"codex","operation":"turn/interrupt","outcome":outcome,"extra":PRIVATE}).to_string() + "\n";
    let sent = line(PRIVATE, "turn_stop.provider", "written");
    let signal = line(PRIVATE, "turn_stop.actor_signalled", PRIVATE);
    let result = line(PRIVATE, "turn_stop.reply", "refused");
    fs::write(&trace, sent.clone() + &signal).unwrap();
    let just_sent = report();
    let context = &just_sent["diagnosis"]["context"];
    assert_eq!(context["delivery"], "written");
    assert!(context["reply"].is_null(), "written cannot imply acceptance");
    for rows in [result.clone() + &signal + &sent, signal.clone() + &sent + &result] {
        fs::write(&trace, rows).unwrap();
        let same = report();
        assert_eq!(same["diagnosis"]["context"]["reply"], "refused");
        assert_eq!(same["diagnosis"]["context"]["delivery"], "written");
        assert_eq!(same["diagnosis"]["cause"], "heartbeat_missing");
        assert!(!same.to_string().contains(PRIVATE));
    }
    fs::write(&trace, signal.clone() + &line("another", "turn_stop.reply", "accepted")).unwrap();
    let mixed = report();
    assert!(mixed["diagnosis"]["context"]["reply"].is_null());
    assert_eq!(mixed["diagnosis"]["context"]["operation"], "concurrent");
    fs::write(&trace, signal + &line(PRIVATE, "turn_stop.provider", PRIVATE)).unwrap();
    assert!(!report().to_string().contains(PRIVATE));
}

#[test]
fn a_window_recovery_does_not_conceal_an_unresolved_engine_stall() {
    let dir = tempfile::tempdir().unwrap();
    let marker = json!({"startedAtMs": NOW - 60_000, "pid": 17, "lastBeatAtMs": NOW - 5000});
    let save = |reason, at, detail| {
        let report = build_box(reason, detail, Some(&marker), dir.path(), at);
        write_box(dir.path(), &report, at);
    };
    let next = || build_box("unclean_exit", Value::Null, Some(&marker), dir.path(), NOW);
    save("engine_link_stall", NOW - 25_000, json!({"stage":"publisher"}));
    save("main_thread_stall", NOW - 20_000, json!({"running":"terminal.conversation"}));
    save("main_thread_recovered", NOW - 10_000, json!({}));
    assert_eq!(next()["diagnosis"]["prior"]["operation"], "publish_state");
    save("engine_link_recovered", NOW - 5000, json!({"stage":"publisher"}));
    assert!(next()["diagnosis"]["prior"].is_null());
}

#[test]
fn a_missing_stop_trace_is_incomplete_not_a_second_operation() {
    let dir = tempfile::tempdir().unwrap();
    let marker = json!({"startedAtMs": NOW - 60_000});
    let signal = json!({"time":iso(NOW - 350), "step":"turn_stop.actor_signalled", "runId":PRIVATE});
    let reply = json!({"time":iso(NOW - 300), "step":"turn_stop.reply", "runId":PRIVATE,
        "traceId":PRIVATE, "outcome":"accepted"});
    fs::write(dir.path().join("run-trace.log"), format!("{signal}\n{reply}\n")).unwrap();
    let report = build_box("page_stall", json!({}), Some(&marker), dir.path(), NOW);
    let context = &report["diagnosis"]["context"];
    assert_eq!(context["operation"], "stop");
    assert_eq!(context["correlation"], "incomplete");
    assert!(context["reply"].is_null());
    assert!(!report.to_string().contains(PRIVATE));
}

#[test]
fn the_actual_input_trace_preserves_only_its_own_slowest_launch_step() {
    use codevalanche_agent_runtime::runtime::run_trace::line;
    let dir = tempfile::tempdir().unwrap();
    let marker = json!({"startedAtMs": NOW - 10_000});
    let logs = dir.path();
    let context = || build_box("engine_link_stall", json!({"stage":"listener"}), Some(&marker), logs, NOW);
    let input = |incident, request| line(&iso(NOW - 200), PRIVATE, "turn_start.input_written",
        &json!({"incidentId":incident, "requestId":request}));
    let timing = |step| line(&iso(NOW - 400), PRIVATE, "turn_start.timing", &json!({
        "incidentId":PRIVATE, "requestId":PRIVATE, "slowest":step, "slowestMs":2800, "totalMs":3600,
    }));
    fs::write(logs.join("run-trace.log"), input(PRIVATE, PRIVATE)).unwrap();
    for step in ["plan.tools_bridge_ready", "acquire.launch_prepared", "handed_to_kept_cli", "process_started"] {
        fs::write(logs.join("run-trace.log.1"), timing(step)).unwrap();
        let report = context();
        let c = &report["diagnosis"]["context"];
        assert_eq!(c["ageMs"], 200);
        assert_eq!(c["slowest"], step);
        assert_eq!(c["slowestMs"], 2800);
        assert!(!report.to_string().contains(PRIVATE));
    }
    for row in [input(PRIVATE, "other"), input("other", PRIVATE), input("", "")] {
        fs::write(logs.join("run-trace.log"), row).unwrap();
        assert!(context()["diagnosis"]["context"]["slowest"].is_null());
    }
    fs::write(logs.join("run-trace.log"), input(PRIVATE, PRIVATE)).unwrap();
    fs::write(logs.join("run-trace.log.1"), timing(PRIVATE)).unwrap();
    assert!(context()["diagnosis"]["context"]["slowest"].is_null());
}
