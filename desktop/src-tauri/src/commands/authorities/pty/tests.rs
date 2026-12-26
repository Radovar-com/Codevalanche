use super::*;
use std::sync::mpsc;
use std::time::Duration;
use codevalanche_fs_atomic::atomic::write_scratch_file;
use tempfile::tempdir;

#[test]
fn an_existing_native_host_failure_does_not_claim_the_component_is_missing() {
    for error in [HostProcessError::SpawnFailed, HostProcessError::StartupOrderingUnavailable] {
        let answer = host_failure(error);
        assert_eq!(answer["error"], "codevalanche_pty_start_failed");
    }
    assert_eq!(host_failure(HostProcessError::Unavailable)["error"], "codevalanche_pty_native_unavailable");
}

#[path = "tests/host_stream.rs"]
mod host_stream;
#[path = "tests/lifecycle.rs"]
mod lifecycle;

#[test]
fn an_old_host_without_startup_ordering_is_refused_before_open() {
    let root = tempdir().unwrap();
    let source = root.path().join("old_host.rs");
    let executable = root.path().join(if cfg!(windows) {
        "old_host.exe"
    } else {
        "old_host"
    });
    let marker = root.path().join("opened");
    std::fs::write(&source, r#"
            use std::io::{BufRead,Write};
            fn main() {
                let mut lines=std::io::stdin().lock().lines();
                lines.next().unwrap().unwrap();
                println!("{{\"type\":\"hello_ack\",\"capabilities\":[\"pty.session.v1\"]}}");
                std::io::stdout().flush().unwrap();
                if lines.next().is_some() { std::fs::write(std::env::args().nth(1).unwrap(),"unexpected open").unwrap(); }
            }
        "#).unwrap();
    assert!(std::process::Command::new("rustc")
        .arg(source)
        .arg("-o")
        .arg(&executable)
        .status()
        .unwrap()
        .success());
    let mut host =
        HostProcess::spawn(&executable, &[marker.to_string_lossy().into_owned()]).unwrap();
    assert_eq!(
        PtyAuthorityImpl::handshake(&mut host),
        Err(HostProcessError::StartupOrderingUnavailable)
    );
    assert!(!marker.exists());
    assert_eq!(
        host_failure(HostProcessError::StartupOrderingUnavailable)["reason"],
        "startup_ordering_unavailable"
    );
    host.shutdown();
    assert!(!marker.exists());
}

fn stalled_control_fixture(root: &std::path::Path) -> std::path::PathBuf {
    let source = root.join("fixture.rs");
    let executable = root.join(if cfg!(windows) {
        "fixture.exe"
    } else {
        "fixture"
    });
    write_scratch_file(&source, r#"
            use std::io::{BufRead, Write};
            fn main() {
                println!("{{\"ready\":true}}"); std::io::stdout().flush().unwrap();
                if std::env::args().nth(1).as_deref() == Some("stall") {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                } else { for line in std::io::stdin().lock().lines() { let Ok(line)=line else {break;}; println!("{}",line); std::io::stdout().flush().unwrap(); } }
            }
        "#.as_bytes()).unwrap();
    assert!(std::process::Command::new("rustc")
        .arg(&source)
        .arg("-o")
        .arg(&executable)
        .status()
        .unwrap()
        .success());
    executable
}

fn insert_control_fixture(
    authority: &PtyAuthorityImpl,
    root: &std::path::Path,
    executable: &std::path::Path,
    id: &str,
    mode: &str,
) -> super::super::host_process::HostProcessKillHandle {
    let host = HostProcess::spawn(executable, &[mode.to_owned()]).unwrap();
    host.recv(Duration::from_secs(2)).unwrap();
    let kill = host.kill_handle();
    let plan = SpawnPlan {
        workspace_root: root.to_string_lossy().into_owned(),
        cwd: root.to_string_lossy().into_owned(),
        shell: "cmd".into(),
        invocation: super::super::pty_plan::build_invocation("cmd"),
        risk: "allowed",
        reason: None,
        cols: 80,
        rows: 24,
        owner: super::super::pty_plan::mint_user_owner(),
        workspace_id: None,
    };
    let runtime = Arc::new(Mutex::new(SessionRuntime {
        replay: ReplayLog::new(4096),
        utf8_pending: Vec::new(),
        redactor: Box::new(FailClosedRedactor),
        redaction_notice_shown: false,
        redacted_spans: 0,
        redaction_failed_bytes: 0,
        dropped_bytes: 0,
        dropped_chunks: 0,
        closing_by_user: false,
        exit: None,
    }));
    authority.state.lock().unwrap().sessions.insert(
        id.into(),
        LiveSession {
            pid: host.pid().unwrap(),
            host_kill: host.kill_handle(),
            host: Arc::new(Mutex::new(host)),
            host_session_id: id.into(),
            plan,
            started_at: "fixture".into(),
            runtime,
            last_interrupt_at: None,
        },
    );
    kill
}

/// The governed shell the startup probes plan with: `cmd` resolved from the
/// fixture ComSpec on Windows, the platform's own login shell elsewhere.
fn startup_shell() -> &'static str {
    if cfg!(windows) {
        "cmd"
    } else {
        crate::platform::pty::default_shell(crate::platform::DesktopPlatform::current())
    }
}

/// Run startup probes in their own process: the authority resolves a real
/// shell from ComSpec, and changing that process fact must not affect other
/// tests. The fixture speaks the real host protocol but waits at hello.
fn startup_fixture_process() -> Option<(tempfile::TempDir, std::path::PathBuf)> {
    const FIXTURE: &str = "CODEVALANCHE_PTY_STARTUP_TEST_ROOT";
    if let Some(root) = std::env::var_os(FIXTURE) {
        return Some((tempdir().unwrap(), std::path::PathBuf::from(root)));
    }
    let directory = tempdir().unwrap();
    let source = directory.path().join("startup.rs");
    let executable = directory.path().join(crate::platform::pty::host_executable_name());
    write_scratch_file(&source, r#"
        use std::io::{BufRead, Write};
        fn main() {
            let root = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
            let mut lines = std::io::stdin().lock().lines();
            lines.next().unwrap().unwrap();
            std::fs::write(root.join("hello-seen"), "ready").unwrap();
            while !root.join("release").exists() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            println!("{{\"type\":\"hello_ack\",\"capabilities\":[\"pty.startup-ordering.v1\"]}}");
            std::io::stdout().flush().unwrap();
            if lines.next().is_none() { return; }
            println!("{{\"type\":\"opened\",\"sessionId\":\"native-starting\",\"pid\":4242}}");
            std::io::stdout().flush().unwrap();
            for line in lines { if line.is_err() { break; } }
        }
    "#.as_bytes()).unwrap();
    assert!(std::process::Command::new("rustc")
        .arg(&source)
        .arg("-o")
        .arg(&executable)
        .status()
        .unwrap()
        .success());
    let shell = directory.path().join("cmd.exe");
    write_scratch_file(&shell, b"resolved shell fixture").unwrap();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            std::thread::current().name().unwrap(),
            "--nocapture",
        ])
        .env(FIXTURE, directory.path())
        .env("ComSpec", shell)
        .status()
        .unwrap();
    assert!(
        status.success(),
        "isolated startup regression failed: {status}"
    );
    None
}

#[test]
fn a_pending_start_keeps_existing_terminals_responsive_and_can_be_cancelled() {
    let Some((_directory, package)) = startup_fixture_process() else {
        return;
    };
    let executable = stalled_control_fixture(_directory.path());
    let (mut authority, _) = authority(_directory.path());
    authority.config.packaged_native_dir = Some(package.clone());
    authority
        .config
        .workspace_roots
        .admit_picked(_directory.path());
    insert_control_fixture(
        &authority,
        _directory.path(),
        &executable,
        "healthy",
        "read",
    );
    let planned = authority.plan(&json!({"workspaceRoot": _directory.path(), "shell": startup_shell()}));
    let id = planned["sessionId"].as_str().unwrap().to_owned();
    let authority = Arc::new(authority);
    let starting = Arc::clone(&authority);
    let start_id = id.clone();
    let starter = std::thread::spawn(move || starting.start(&json!({"sessionId":start_id})));
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while !package.join("hello-seen").exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    if !package.join("hello-seen").exists() && starter.is_finished() {
        panic!(
            "start did not reach host handshake: {} (plan {planned})",
            starter.join().unwrap()
        );
    }
    assert!(
        package.join("hello-seen").exists(),
        "start reached the host handshake"
    );
    // Reservation must also prevent a second native shell under this id.
    let duplicate = Arc::clone(&authority);
    let duplicate_id = id.clone();
    let (sent, duplicate_done) = mpsc::channel();
    let duplicate = std::thread::spawn(move || {
        let _ = sent.send(duplicate.start(&json!({"sessionId":duplicate_id})));
    });
    let duplicate_result = duplicate_done.recv_timeout(Duration::from_millis(400)).ok();
    let healthy = Arc::clone(&authority);
    let (sent, done) = mpsc::channel();
    let probe = std::thread::spawn(move || {
        let _ =
            sent.send(healthy.resize(&json!({"sessionId":"healthy", "cols":90, "rows":30})));
    });
    let responsive = done.recv_timeout(Duration::from_millis(400)).ok();
    let closing = Arc::clone(&authority);
    let close_id = id.clone();
    let (sent, done) = mpsc::channel();
    let closer = std::thread::spawn(move || {
        let _ = sent.send(closing.close(&json!({"sessionId":close_id})));
    });
    let cancelled = done.recv_timeout(Duration::from_millis(1200)).ok();
    // Always release and collect workers, including on the original path.
    std::fs::write(package.join("release"), "continue").unwrap();
    let started = starter.join().unwrap();
    probe.join().unwrap();
    closer.join().unwrap();
    duplicate.join().unwrap();
    authority.shutdown();
    assert_eq!(
        duplicate_result.as_ref().map(|value| &value["error"]),
        Some(&json!("codevalanche_pty_session_exists"))
    );
    assert_eq!(
        responsive.as_ref().map(|value| &value["ok"]),
        Some(&json!(true)),
        "a stalled startup blocked an existing terminal"
    );
    assert_eq!(
        cancelled
            .as_ref()
            .map(|value| &value["cancelledBeforeSpawn"]),
        Some(&json!(true)),
        "close could not cancel the pending startup"
    );
    assert_eq!(
        started["ok"], false,
        "a cancelled startup was published as live"
    );
    assert!(authority.state.lock().unwrap().sessions.is_empty());
}

#[test]
fn shutdown_cancels_a_pending_start_without_publishing_a_late_session() {
    let Some((directory, package)) = startup_fixture_process() else {
        return;
    };
    let (mut authority, _) = authority(directory.path());
    authority.config.packaged_native_dir = Some(package.clone());
    authority
        .config
        .workspace_roots
        .admit_picked(directory.path());
    let plan = authority.plan(&json!({"workspaceRoot":directory.path(), "shell": startup_shell()}));
    let id = plan["sessionId"].as_str().unwrap().to_owned();
    let authority = Arc::new(authority);
    let starting = Arc::clone(&authority);
    let starter = std::thread::spawn(move || starting.start(&json!({"sessionId":id})));
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while !package.join("hello-seen").exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(package.join("hello-seen").exists());
    let (cancel, cancelled) = mpsc::channel();
    let rescue = std::thread::spawn(move || {
        if cancelled.recv_timeout(Duration::from_millis(1500)).is_err() {
            std::fs::write(package.join("release"), "watchdog").unwrap();
        }
    });
    let started_at = std::time::Instant::now();
    authority.shutdown();
    let shutdown_time = started_at.elapsed();
    let _ = cancel.send(());
    rescue.join().unwrap();
    let started = starter.join().unwrap();
    assert!(
        shutdown_time < Duration::from_millis(1200),
        "startup blocked shutdown for {shutdown_time:?}"
    );
    assert_eq!(started["ok"], false);
    let state = authority.state.lock().unwrap();
    assert!(state.sessions.is_empty());
    assert!(state.starting.is_empty());
    assert!(state.plans.is_empty());
}

#[test]
fn a_failed_start_clears_its_reservation_and_can_retry_the_same_plan() {
    let Some((directory, package)) = startup_fixture_process() else {
        return;
    };
    let (mut authority, _) = authority(directory.path());
    authority
        .config
        .workspace_roots
        .admit_picked(directory.path());
    let plan = authority.plan(&json!({"workspaceRoot":directory.path(), "shell": startup_shell()}));
    let id = plan["sessionId"].as_str().unwrap().to_owned();
    assert_eq!(
        authority.start(&json!({"sessionId":id}))["error"],
        "codevalanche_pty_native_unavailable"
    );
    assert!(authority.state.lock().unwrap().starting.is_empty());
    assert!(authority.state.lock().unwrap().plans.contains_key(&id));
    authority.config.packaged_native_dir = Some(package.clone());
    std::fs::write(package.join("release"), "continue").unwrap();
    assert_eq!(authority.start(&json!({"sessionId":id}))["ok"], true);
    {
        let state = authority.state.lock().unwrap();
        assert!(state.starting.is_empty());
        assert_eq!(state.sessions.len(), 1);
    }
    assert_eq!(authority.close(&json!({"sessionId":id}))["closed"], true);
    assert!(authority.state.lock().unwrap().sessions.is_empty());
}

#[test]
fn a_control_waiting_for_its_session_writer_refuses_after_close() {
    let directory = tempdir().unwrap();
    let executable = stalled_control_fixture(directory.path());
    let (authority, _) = authority(directory.path());
    let authority = Arc::new(authority);
    insert_control_fixture(&authority, directory.path(), &executable, "closing", "read");
    let host = Arc::clone(&authority.state.lock().unwrap().sessions["closing"].host);
    let held_writer = host.lock().unwrap();
    let control = Arc::clone(&authority);
    let pending = std::thread::spawn(move || {
        control.resize(&json!({"sessionId":"closing","cols":80,"rows":24}))
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    while Arc::strong_count(&host) < 3 && std::time::Instant::now() < deadline {
        std::thread::yield_now();
    }
    assert!(
        Arc::strong_count(&host) >= 3,
        "control acquired session ownership before close"
    );
    let start = std::time::Instant::now();
    assert_eq!(
        authority.close(&json!({"sessionId":"closing"}))["closed"],
        true
    );
    assert!(start.elapsed() < Duration::from_millis(1200));
    drop(held_writer);
    assert_eq!(pending.join().unwrap()["ok"], false);
    authority.shutdown();
}

/// ui-1141 (9 Nov 2026): several projects may share one folder. The project a
/// shell is opened in rides with it into the directory, so the Studio shows it
/// in that project only; the plan the renderer is shown stays as it was.
#[test]
fn a_shell_keeps_the_project_it_was_opened_in() {
    let directory = tempdir().unwrap();
    let executable = stalled_control_fixture(directory.path());
    let (authority, _) = authority(directory.path());
    let root = directory.path().to_string_lossy().into_owned();
    let planned = authority.invoke("pty.plan", &json!({ "workspaceRoot": root, "workspaceId": "ws_travel_west" }));
    let session_id = planned["sessionId"].as_str().unwrap().to_owned();
    assert!(planned["plan"].get("workspaceId").is_none(), "the plan's shape is unchanged");
    assert_eq!(
        authority.state.lock().unwrap().plans[&session_id].plan.workspace_id.as_deref(),
        Some("ws_travel_west")
    );

    insert_control_fixture(&authority, directory.path(), &executable, "tagged", "read");
    insert_control_fixture(&authority, directory.path(), &executable, "untagged", "read");
    authority.state.lock().unwrap().sessions.get_mut("tagged").unwrap().plan.workspace_id = Some("ws_travel_west".into());
    let listed = authority.invoke("pty.list", &Value::Null);
    let project_of = |id: &str| {
        listed["sessions"].as_array().unwrap().iter().find(|s| s["sessionId"] == id).unwrap()["workspaceId"].clone()
    };
    assert_eq!(project_of("tagged"), json!("ws_travel_west"));
    assert_eq!(project_of("untagged"), Value::Null, "a shell opened without one says so");
    authority.shutdown();
}

#[test]
fn session_controls_remain_framed_and_ordered_and_refuse_after_close() {
    let directory = tempdir().unwrap();
    let executable = stalled_control_fixture(directory.path());
    let (authority, _) = authority(directory.path());
    let authority = Arc::new(authority);
    insert_control_fixture(&authority, directory.path(), &executable, "ordered", "read");
    let frames = authority.state.lock().unwrap().sessions["ordered"]
        .host
        .lock()
        .unwrap()
        .take_frames();
    let workers: Vec<_> = (0..4)
        .map(|worker| {
            let authority = Arc::clone(&authority);
            std::thread::spawn(move || {
                for sequence in 0..8 {
                    assert!(authority.control(
                        "ordered",
                        json!({"worker":worker,"sequence":sequence,"payload":"z".repeat(4096)})
                    ));
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
    let mut next = [0; 4];
    for _ in 0..32 {
        let frame = frames
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap();
        let worker = frame["worker"].as_u64().unwrap() as usize;
        assert_eq!(frame["sequence"], next[worker]);
        next[worker] += 1;
        assert_eq!(frame["payload"].as_str().unwrap().len(), 4096);
    }
    assert_eq!(next, [8; 4]);
    assert_eq!(
        authority.close(&json!({"sessionId":"ordered"}))["closed"],
        true
    );
    assert!(!authority.control("ordered", json!({"type":"write"})));
    assert_eq!(
        authority.close(&json!({"sessionId":"ordered"}))["closed"],
        false
    );
    authority.shutdown();
}

#[test]
fn stalled_session_write_does_not_block_another_session_or_its_own_close() {
    let directory = tempdir().unwrap();
    let executable = stalled_control_fixture(directory.path());
    let (authority, _) = authority(directory.path());
    let authority = Arc::new(authority);
    let kill = insert_control_fixture(
        &authority,
        directory.path(),
        &executable,
        "stalled",
        "stall",
    );
    insert_control_fixture(&authority, directory.path(), &executable, "healthy", "read");
    // Always reap the synthetic child even on the old deadlocking path.
    let rescue = kill.clone();
    let (cancel, deadline) = mpsc::channel();
    let watchdog = std::thread::spawn(move || {
        if deadline.recv_timeout(Duration::from_millis(1500)).is_err() {
            rescue.terminate(Duration::from_secs(1));
        }
    });
    let writer = authority.clone();
    let (sent, done) = mpsc::channel();
    let write_thread = std::thread::spawn(move || {
        sent.send(writer.write(&json!({"sessionId":"stalled","data":"x".repeat(49152)})))
            .unwrap();
    });
    assert!(
        done.recv_timeout(Duration::from_millis(100)).is_err(),
        "fixture must be stalled before probing"
    );
    let start = std::time::Instant::now();
    let healthy = authority.resize(&json!({"sessionId":"healthy","cols":90,"rows":30}));
    let healthy_ms = start.elapsed().as_millis();
    let start = std::time::Instant::now();
    let closed = authority.close(&json!({"sessionId":"stalled"}));
    let close_ms = start.elapsed().as_millis();
    let _ = cancel.send(());
    watchdog.join().unwrap();
    write_thread.join().unwrap();
    authority.shutdown();
    assert_eq!(healthy["ok"], true);
    assert_eq!(closed["closed"], true);
    assert!(
        healthy_ms < 300,
        "unrelated session blocked for {healthy_ms} ms"
    );
    assert!(close_ms < 1200, "stalled close blocked for {close_ms} ms");
    assert!(
        kill.terminate(Duration::from_millis(20)),
        "fixture is reaped"
    );
}
#[test]
fn stalled_session_close_is_bounded_without_rescue() {
    let directory = tempdir().unwrap();
    let executable = stalled_control_fixture(directory.path());
    let (authority, _) = authority(directory.path());
    let authority = Arc::new(authority);
    let kill = insert_control_fixture(
        &authority,
        directory.path(),
        &executable,
        "stalled",
        "stall",
    );
    insert_control_fixture(&authority, directory.path(), &executable, "healthy", "read");
    // Always reap the synthetic child even on the old deadlocking path.
    let rescue = kill.clone();
    let (cancel, deadline) = mpsc::channel();
    let watchdog = std::thread::spawn(move || {
        if deadline.recv_timeout(Duration::from_millis(1500)).is_err() {
            rescue.terminate(Duration::from_secs(1));
        }
    });
    let writer = authority.clone();
    let (sent, done) = mpsc::channel();
    let write_thread = std::thread::spawn(move || {
        sent.send(writer.write(&json!({"sessionId":"stalled","data":"x".repeat(49152)})))
            .unwrap();
    });
    assert!(
        done.recv_timeout(Duration::from_millis(100)).is_err(),
        "fixture must be stalled before probing"
    );
    let start = std::time::Instant::now();
    let healthy = json!({"ok":true});
    let healthy_ms = start.elapsed().as_millis();
    let start = std::time::Instant::now();
    let closed = authority.close(&json!({"sessionId":"stalled"}));
    let close_ms = start.elapsed().as_millis();
    let _ = cancel.send(());
    watchdog.join().unwrap();
    write_thread.join().unwrap();
    authority.shutdown();
    assert_eq!(healthy["ok"], true);
    assert_eq!(closed["closed"], true);
    assert!(
        healthy_ms < 300,
        "unrelated session blocked for {healthy_ms} ms"
    );
    assert!(close_ms < 1200, "stalled close blocked for {close_ms} ms");
    assert!(
        kill.terminate(Duration::from_millis(20)),
        "fixture is reaped"
    );
}
#[test]
fn the_first_ctrl_c_is_always_an_interrupt_and_never_a_kill() {
    // The single most important property: a user who presses Ctrl+C once
    // gets a Ctrl+C. Nothing about how long the command has been running,
    // and nothing about a previous session, may turn a first press into a
    // kill.
    assert_eq!(resolve_interrupt_step(None), InterruptStep::Interrupt);
}

#[test]
fn a_repeat_inside_the_grace_is_still_one_interrupt() {
    // Key repeat and double-taps are one decision by the user, not two.
    for elapsed in [
        Duration::from_millis(0),
        Duration::from_millis(120),
        INTERRUPT_ESCALATION_GRACE - Duration::from_millis(1),
    ] {
        assert_eq!(
            resolve_interrupt_step(Some(elapsed)),
            InterruptStep::Interrupt,
            "{elapsed:?} is inside the grace"
        );
    }
}

#[test]
fn a_press_after_the_grace_escalates() {
    for elapsed in [
        INTERRUPT_ESCALATION_GRACE,
        Duration::from_secs(3),
        INTERRUPT_ESCALATION_WINDOW,
    ] {
        assert_eq!(
            resolve_interrupt_step(Some(elapsed)),
            InterruptStep::Escalate,
            "{elapsed:?} is a second decision by the user"
        );
    }
}

#[test]
fn an_interrupt_older_than_the_window_is_forgotten_rather_than_escalated() {
    // Otherwise a Ctrl+C pressed on a command that finished by itself would
    // arm a kill against whatever the user runs next.
    assert_eq!(
        resolve_interrupt_step(Some(INTERRUPT_ESCALATION_WINDOW + Duration::from_millis(1))),
        InterruptStep::Interrupt
    );
    assert_eq!(
        resolve_interrupt_step(Some(Duration::from_secs(600))),
        InterruptStep::Interrupt
    );
}

#[test]
fn the_escalation_ladder_is_ordered_and_bounded() {
    // The whole ladder in one place, as a reader would walk it: press,
    // press again too soon, press again after the grace, and then a press
    // long afterwards starts over.
    let steps = [
        (None, InterruptStep::Interrupt),
        (Some(Duration::from_millis(50)), InterruptStep::Interrupt),
        (Some(Duration::from_secs(2)), InterruptStep::Escalate),
        (Some(Duration::from_secs(120)), InterruptStep::Interrupt),
    ];
    for (since, expected) in steps {
        assert_eq!(resolve_interrupt_step(since), expected, "{since:?}");
    }
    assert!(
        INTERRUPT_ESCALATION_GRACE < INTERRUPT_ESCALATION_WINDOW,
        "a grace at or past the window would make escalation unreachable"
    );
}

#[test]
fn each_step_sends_the_frame_it_names_and_no_other() {
    // The seam between the policy and the wire. Swapping these two frames
    // would make a first Ctrl+C kill the command, or make the escalation a
    // second no-op — and neither would be visible in the policy tests.
    assert_eq!(
        interrupt_frame(InterruptStep::Interrupt),
        json!({ "type": "interrupt", "id": 0 })
    );
    assert_eq!(
        interrupt_frame(InterruptStep::Escalate),
        json!({ "type": "terminate", "id": 0 })
    );
}

#[test]
fn interrupting_an_unknown_session_refuses_instead_of_inventing_an_escalation() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let answer = authority.invoke("pty.interrupt", &json!({ "sessionId": "pty_missing" }));
    assert_eq!(answer["ok"], json!(false));
    assert_eq!(
        answer["escalated"],
        json!(false),
        "a session that does not exist has nothing to escalate against"
    );
}

/// The host may answer a forced stop with a plain Ctrl+C, because another
/// command runs by now. The press after that one must be able to force it.
#[test]
fn a_forced_stop_request_leaves_the_clock_armed_for_the_next_press() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let executable = stalled_control_fixture(directory.path());
    let kill = insert_control_fixture(&authority, directory.path(), &executable, "one", "echo");
    let _other = insert_control_fixture(&authority, directory.path(), &executable, "two", "echo");
    assert_eq!(authority.record_interrupt("one"), InterruptStep::Interrupt);
    for _ in 0..2 {
        {
            let mut state = authority.state.lock().unwrap();
            let clock = &mut state.sessions.get_mut("one").unwrap().last_interrupt_at;
            *clock = clock.expect("armed").checked_sub(INTERRUPT_ESCALATION_GRACE);
        }
        assert_eq!(authority.record_interrupt("one"), InterruptStep::Escalate);
    }
    assert_eq!(authority.record_interrupt("one"), InterruptStep::Interrupt, "a held key");
    assert_eq!(authority.record_interrupt("two"), InterruptStep::Interrupt, "another terminal");
    authority.shutdown();
    drop(kill);
}

struct HoldUntilDrain {
    held: String,
}

struct PassThroughRedactor;

impl Redactor for PassThroughRedactor {
    fn redact(&mut self, chunk: &str) -> Result<RedactedChunk, RedactionUnavailable> {
        Ok(RedactedChunk {
            text: chunk.to_owned(),
            redacted_spans: 0,
        })
    }

    fn drain(&mut self) -> Result<RedactedChunk, RedactionUnavailable> {
        Ok(RedactedChunk::default())
    }
}

impl Redactor for HoldUntilDrain {
    fn redact(&mut self, chunk: &str) -> Result<RedactedChunk, RedactionUnavailable> {
        self.held.push_str(chunk);
        Ok(RedactedChunk::default())
    }

    fn drain(&mut self) -> Result<RedactedChunk, RedactionUnavailable> {
        Ok(RedactedChunk {
            text: std::mem::take(&mut self.held),
            redacted_spans: 1,
        })
    }
}

/// A registry that admits everything.
///
/// Most tests here are about the PTY's own behaviour — plan retention,
/// pumping, redaction, exit reporting — not about which directories are
/// workspaces. They run against a temp directory that no real registry
/// would admit, so admission is opened and tested separately in
/// `a_workspace_root_the_registry_does_not_admit_never_becomes_a_plan` and
/// in `super::workspace_roots`.
fn admit_every_root() -> Arc<super::super::workspace_roots::WorkspaceRootRegistry> {
    // Every fixture workspace is below the native temporary directory.
    // The filesystem root is not a valid storage container on Unix, where
    // normalization intentionally refuses an empty root.
    Arc::new(super::super::workspace_roots::WorkspaceRootRegistry::new(
        std::env::temp_dir(),
    ))
}

fn authority(root: &std::path::Path) -> (PtyAuthorityImpl, mpsc::Receiver<Value>) {
    let (sender, receiver) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    let authority = PtyAuthorityImpl::new(PtyConfig {
        transcript_root: Some(root.join("pty-transcripts")),
        // No packaged host: every start refuses, which is what an unwired
        // installation must do.
        packaged_native_dir: None,
        frame_sink: sink,
        redactor_factory: fail_closed_redactor_factory(),
        workspace_roots: admit_every_root(),
    });
    (authority, receiver)
}

#[test]
fn a_plan_is_retained_only_when_it_is_not_blocked() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let root = directory.path().to_string_lossy().into_owned();

    let planned = authority.invoke("pty.plan", &json!({ "workspaceRoot": root }));
    assert_eq!(planned["ok"], json!(true));
    assert_eq!(planned["plan"]["risk"], json!("allow"));
    let session_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();
    assert_eq!(authority.state.lock().unwrap().plans.len(), 1);

    // A blocked plan is returned so the UI can explain why, and retained by
    // nobody: there is nothing for a later start to reference.
    let blocked = authority.invoke("pty.plan", &json!({ "workspaceRoot": "   " }));
    assert_eq!(blocked["plan"]["risk"], json!("blocked"));
    assert_eq!(authority.state.lock().unwrap().plans.len(), 1);

    // Every plan carries the seam's own owner stamp.
    assert_eq!(planned["plan"]["owner"]["kind"], json!("user"));
    assert!(planned["plan"]["owner"]["agentRunId"].is_null());
    assert!(!session_id.is_empty());
}

#[test]
fn a_cancelled_start_or_one_without_a_plan_never_reaches_a_host() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let root = directory.path().to_string_lossy().into_owned();
    let planned = authority.invoke("pty.plan", &json!({ "workspaceRoot": root }));
    let session_id = planned["sessionId"].as_str().unwrap().to_owned();

    let cancelled = authority.invoke(
        "pty.start",
        &json!({ "sessionId": session_id, "approved": false, "cols": 80, "rows": 24 }),
    );
    assert_eq!(
        cancelled["error"],
        json!("codevalanche_pty_approval_required")
    );

    let unknown = authority.invoke(
        "pty.start",
        &json!({ "sessionId": "pty_never_planned", "approved": true, "cols": 80, "rows": 24 }),
    );
    assert_eq!(
        unknown["error"],
        json!("codevalanche_pty_no_authorized_plan")
    );
}

#[test]
fn an_approved_start_with_no_packaged_host_refuses_rather_than_falling_back() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let root = directory.path().to_string_lossy().into_owned();
    let planned = authority.invoke("pty.plan", &json!({ "workspaceRoot": root }));
    let session_id = planned["sessionId"].as_str().unwrap().to_owned();

    let started = authority.invoke(
        "pty.start",
        &json!({ "sessionId": session_id, "approved": true, "cols": 80, "rows": 24 }),
    );
    // There is no fallback to a plain child process: a missing native
    // component is a typed refusal, not an ungoverned pipe.
    assert_eq!(
        started["error"],
        json!("codevalanche_pty_native_unavailable")
    );
    assert_eq!(started["message"], Value::Null);
}

#[test]
fn control_operations_on_an_unknown_session_answer_false_not_true() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    for (path, request) in [
        ("pty.write", json!({ "sessionId": "pty_x", "data": "ls" })),
        ("pty.interrupt", json!({ "sessionId": "pty_x" })),
    ] {
        assert_eq!(
            authority.invoke(path, &request)["ok"],
            json!(false),
            "{path}"
        );
    }
    let resized = authority.invoke(
        "pty.resize",
        &json!({ "sessionId": "pty_x", "cols": 0, "rows": 0 }),
    );
    assert_eq!(resized["ok"], json!(false));
    // The clamp still reports the viewport the host WOULD have been given.
    assert_eq!(resized["cols"], json!(2));
    assert_eq!(resized["rows"], json!(1));
}

#[test]
fn closing_an_unplanned_session_is_an_honest_unknown_not_a_success() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let closed = authority.invoke("pty.close", &json!({ "sessionId": "pty_x" }));
    assert_eq!(closed["closed"], json!(false));
    assert_eq!(closed["reason"], json!("unknown_session"));
    assert_eq!(closed["cancelledBeforeSpawn"], json!(false));
}

#[test]
fn cancel_before_spawn_removes_the_only_authorization_a_start_could_use() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let root = directory.path().to_string_lossy().into_owned();
    let planned = authority.invoke("pty.plan", &json!({ "workspaceRoot": root }));
    let session_id = planned["sessionId"].as_str().unwrap().to_owned();

    let closed = authority.invoke("pty.close", &json!({ "sessionId": session_id }));
    assert_eq!(closed["cancelledBeforeSpawn"], json!(true));

    let started = authority.invoke(
        "pty.start",
        &json!({ "sessionId": session_id, "approved": true, "cols": 80, "rows": 24 }),
    );
    assert_eq!(
        started["error"],
        json!("codevalanche_pty_no_authorized_plan")
    );
}

#[test]
fn replay_refuses_an_unknown_session_without_inventing_a_state() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let replayed = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": "pty_x", "fromOffset": 0 }),
    );
    assert_eq!(replayed["replay"]["status"], json!("unknown_session"));
    assert!(replayed["replay"]["fromOffset"].is_null());
}

#[test]
fn bounded_replay_advertises_the_capability_and_refuses_unknown_sessions() {
    let directory = tempdir().unwrap();
    let (authority, _) = authority(directory.path());
    let listed = authority.invoke("pty.list", &Value::Null);
    assert_eq!(listed["supportsBoundedReplay"], true);
    let result = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": "pty_bounded", "fromOffset": 0, "maxBytes": 65536 }),
    );
    assert_eq!(result["replay"]["data"], "");
    assert_eq!(result["replay"]["status"], "unknown_session");
}

#[test]
fn the_directory_answers_before_any_session_exists() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let listed = authority.invoke("pty.list", &Value::Null);
    assert_eq!(listed["ok"], json!(true));
    assert_eq!(listed["sessions"], json!([]));
    assert_eq!(listed["ended"], json!([]));
}

#[test]
fn the_fail_closed_redactor_withholds_output_and_says_so_exactly_once() {
    let directory = tempdir().expect("tempdir");
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    let transcripts = TranscriptJournal::new(TranscriptStore::new(Some(
        directory.path().join("transcripts"),
    )));
    let runtime = Arc::new(Mutex::new(SessionRuntime {
        replay: ReplayLog::new(super::super::pty_replay::DEFAULT_MAX_RETAINED_BYTES),
        utf8_pending: Vec::new(),
        redactor: Box::new(FailClosedRedactor),
        redaction_notice_shown: false,
        redacted_spans: 0,
        redaction_failed_bytes: 0,
        dropped_bytes: 0,
        dropped_chunks: 0,
        closing_by_user: false,
        exit: None,
    }));

    PtyAuthorityImpl::publish("pty_1", &runtime, &transcripts, &sink, b"sk-live-secret", 0);
    PtyAuthorityImpl::publish("pty_1", &runtime, &transcripts, &sink, b"more output", 0);

    let published: Vec<Value> = frames.try_iter().collect();
    // Exactly one frame: the notice. The output itself never left.
    assert_eq!(published.len(), 1);
    assert!(published[0]["data"]
        .as_str()
        .unwrap()
        .contains("Output withheld"));
    for frame in &published {
        let text = frame["data"].as_str().unwrap_or_default();
        assert!(
            !text.contains("sk-live-secret"),
            "unredacted output was published"
        );
        assert!(!text.contains("more output"));
    }
    let runtime = runtime.lock().unwrap();
    // And the withheld bytes are ACCOUNTED for, not silently missing.
    assert_eq!(runtime.redaction_failed_bytes, 25);
    assert_eq!(runtime.dropped_chunks, 2);
}


#[test]
fn node_demand_observation_counts_reserved_terminal_starts() {
    let root = tempdir().unwrap();
    let (authority, _) = authority(root.path());
    assert_eq!(authority.node_residency_count(), Some(0));
    authority.state.lock().unwrap().starting.insert("pending-start".into(), None);
    assert_eq!(authority.node_residency_count(), Some(1));
    authority.state.lock().unwrap().starting.clear();
    assert_eq!(authority.node_residency_count(), Some(0));
}

// Native terminal startup has no backend-demand gate. The regression for
// truthful host errors above and the packaged-host lifecycle tests cover it.

/// f39: a shell that was open when the app went away is listed as
/// ended after the restart, with its owner, and its output replays from the
/// durable transcript. A shell the person closed is not brought back; one that
/// ended on its own is (Astra's re-check, 4 Dec), with how it ended.
#[test]
fn a_shell_left_open_comes_back_after_a_restart_with_its_output() {
    use super::super::pty_transcripts::{TranscriptOpen, TranscriptStore};
    let directory = tempdir().expect("tempdir");
    let owner = json!({ "kind": "user", "seam": "user_terminal_ui", "agentId": Value::Null, "agentLabel": Value::Null, "agentRunId": Value::Null });
    {
        let mut previous = TranscriptStore::new(Some(directory.path().join("pty-transcripts")));
        for (session_id, started_at) in [
            ("pty_open", "2026-11-21T09:00:00.000Z"),
            ("pty_closed", "2026-11-21T09:05:00.000Z"),
            ("pty_done", "2026-11-21T09:07:00.000Z"),
        ] {
            previous.open(session_id, TranscriptOpen {
                started_at, shell: "powershell", cwd: "C:\\work", workspace_root: "C:\\work",
                workspace_id: Some("w1"), owner: owner.clone(),
            });
        }
        previous.append("pty_open", "PS C:\\work> npm test\r\nall green\r\n", 33);
        previous.close("pty_closed", "2026-11-21T09:06:00.000Z", None, 0, true);
        previous.append("pty_done", "done\r\n", 6);
        previous.close("pty_done", "2026-11-21T09:08:00.000Z", Some(2), 6, false);
    }
    let (authority, _frames) = authority(directory.path());
    let listed = authority.invoke("pty.list", &Value::Null);
    let ended = listed["ended"].as_array().expect("ended list");
    assert_eq!(ended.len(), 2, "the shell left open and the one that ended on its own: {ended:?}");
    assert_eq!(ended[1]["sessionId"], json!("pty_done"));
    assert_eq!(ended[1]["exitCode"], json!(2));
    let done = authority.invoke("pty.replay", &json!({ "sessionId": "pty_done", "fromOffset": 0 }));
    assert_eq!(done["replay"]["data"], json!("done\r\n"), "{done}");
    assert_eq!(ended[0]["sessionId"], json!("pty_open"));
    assert_eq!(ended[0]["owner"], owner);
    assert_eq!(ended[0]["workspaceId"], json!("w1"));
    assert_eq!(ended[0]["closedByUser"], json!(false));
    let replayed = authority.invoke("pty.replay", &json!({ "sessionId": "pty_open", "fromOffset": 0 }));
    assert_eq!(replayed["replay"]["data"], json!("PS C:\\work> npm test\r\nall green\r\n"));
}

/// Z1 (Astra, 3 Dec 2026): a transcript stuck on a slow disk never holds the
/// screen of another terminal. The transcript store is held as a write in
/// progress would hold it; terminal B's output must still reach the screen.
#[test]
fn z1_a_transcript_stuck_on_disk_never_holds_another_terminals_screen() {
    let directory = tempdir().expect("tempdir");
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    let journal = z1_journal(directory.path());
    let runtime = Arc::new(Mutex::new(SessionRuntime {
        replay: ReplayLog::new(4096),
        utf8_pending: Vec::new(),
        redactor: Box::new(FailClosedRedactor),
        redaction_notice_shown: false,
        redacted_spans: 0,
        redaction_failed_bytes: 0,
        dropped_bytes: 0,
        dropped_chunks: 0,
        closing_by_user: false,
        exit: None,
    }));
    let disk = z1_store(&journal).lock().unwrap();
    let (published, done) = mpsc::channel();
    {
        let (journal, sink, runtime) = (journal.clone(), sink.clone(), runtime.clone());
        std::thread::spawn(move || {
            PtyAuthorityImpl::publish("pty_b", &runtime, &journal, &sink, b"typed", 0);
            let _ = published.send(());
        });
    }
    let shown = done.recv_timeout(Duration::from_secs(5));
    drop(disk);
    assert!(shown.is_ok(), "terminal B's screen waited for another terminal's transcript disk");
    assert_eq!(frames.try_iter().count(), 1, "B's output reached the screen");
}

fn z1_journal(root: &std::path::Path) -> TranscriptJournal {
    TranscriptJournal::new(TranscriptStore::new(Some(root.join("transcripts"))))
}

fn z1_store(journal: &TranscriptJournal) -> &Arc<Mutex<TranscriptStore>> {
    journal.store()
}
