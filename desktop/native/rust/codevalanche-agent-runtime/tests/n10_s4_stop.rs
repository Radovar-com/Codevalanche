//! S4 (MANDAT-FINAL, nota 10): Stop ends the turn, and only the turn.
//!
//! Level 2, real Windows processes. The runtime, its Stops (the owner's
//! `NativeRuntime::cancel`, the Coordinator's `request_cancel` and its 5 s
//! escalation to `abort_active_run`), the Claude actor and the contained helper
//! (`codevalanche-agent-process-host`) are the product's own. The fake Claude
//! CLI is a PowerShell script speaking stream-json; in each turn it starts a
//! child that sleeps 10 minutes and that child starts a detached grandchild.
//! Every process is known by the pid it wrote when it started and held by the
//! handle opened then, never by name. Each test ends every process it made.
//!
//! Needs `FN3_TEST_ROOT` and the helper built next to the test
//! (`cargo build -p codevalanche-agent-process --bin codevalanche-agent-process-host`).
#![cfg(windows)]
#![allow(dead_code)]

#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}

#[path = "support/n10_s4_harness.rs"]
mod s4;

use s4::{Mode, Scenario};
use std::time::{Duration, Instant};

fn after(at: Instant, offset: Duration) {
    std::thread::sleep(offset.saturating_sub(at.elapsed()));
}

#[test]
fn foreground_command_output_reaches_the_journal_until_owner_stop() {
    use codevalanche_agent_runtime::steps::fold_run_steps;
    use serde_json::json;
    use std::{fs, sync::Arc};

    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let script = dir.path().join("foreground.ps1");
    fs::write(&script, r#"
$out = [Console]::Out
$lines = @()
while (($line = [Console]::In.ReadLine()) -ne $null) {
    $frame = $line | ConvertFrom-Json
    if ($frame.type -eq 'user') {
        $out.WriteLine('{"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}')
        $out.WriteLine('{"type":"assistant","session_id":"11111111-1111-4111-8111-111111111111","message":{"id":"m","content":[{"type":"tool_use","id":"build","name":"Bash","input":{"command":"npm run build"}}]}}')
        $out.WriteLine('{"type":"system","subtype":"task_started","session_id":"11111111-1111-4111-8111-111111111111","task_type":"local_bash","is_backgrounded":false,"task_id":"fg","tool_use_id":"build"}')
    } elseif ($frame.type -eq 'control_request') {
        $body = @{}
        if ($frame.request.subtype -eq 'get_task_output' -and $frame.request.task_id -eq 'fg') {
            $lines += "build $($lines.Count + 1)"
            $body.output = $lines -join [char]10
            Add-Content -LiteralPath (Join-Path $PSScriptRoot 'reads') -Value $lines.Count
        }
        if ($frame.request.subtype -eq 'interrupt') {
            Set-Content -LiteralPath (Join-Path $PSScriptRoot 'interrupted') -Value $frame.request_id
        }
        $out.WriteLine((@{type='control_response';response=@{subtype='success';request_id=$frame.request_id;response=$body}} | ConvertTo-Json -Depth 5 -Compress))
    }
    $out.Flush()
}
"#).unwrap();
    let actor = s4::Turn { helper: s4::helper(), script, cwd: dir.path().into(), helper_pid: Default::default() };
    let (_temp, runtime, mut ctx, run, _) = runtime_fixture::execution_fixture(Arc::new(actor), false);
    runtime.execute(&ctx, &run).unwrap();
    let snapshot = || fold_run_steps(&runtime.store.read_run(&run).unwrap()).unwrap();
    let wait = |limit: Duration, probe: &dyn Fn() -> bool| {
        let start = Instant::now();
        while !probe() {
            assert!(start.elapsed() < limit, "timed out, snapshot: {}", snapshot());
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    let row = || snapshot()["steps"].as_array().unwrap().iter().find(|s| s["id"] == "claude:build").cloned().unwrap_or_default();
    wait(s4::PREPARATION, &|| row()["output"]["lines"] == json!(["build 1", "build 2"]));
    assert_eq!(row()["status"], "running");
    assert_eq!(row()["label"], "npm run build");
    ctx.request_id = "req_fedcba987654".into();
    runtime.cancel(&ctx, &run, "user").unwrap();
    let receipt = || fs::read_to_string(dir.path().join("interrupted")).unwrap_or_default();
    wait(Duration::from_secs(15), &|| !receipt().trim().is_empty() && snapshot()["settled"] == true);
    assert_eq!(receipt().trim(), ctx.request_id);
    let at_stop = row();
    assert_eq!(at_stop["status"], "stopped");
    let reads = || fs::read(dir.path().join("reads")).unwrap();
    let before = reads();
    std::thread::sleep(Duration::from_millis(2200));
    assert_eq!(reads(), before);
    assert_eq!(row(), at_stop);
    runtime.revoke(&run).unwrap();
}

/// Step 1 of S4: which real Stop leaves the turn's processes alive, and why.
/// A measurement: it prints, for each Stop path, the processes alive after it.
#[test]
fn n10_s4_measure_stop_paths() {
    let report = |name: &str, s: &Scenario, before: Vec<(String, u32)>, stop: String, points: &[(Duration, Vec<String>)]| {
        eprintln!("n10_s4 measure {name}: before {before:?}; stop answered {stop}; status after {}", s.status());
        for (at, alive) in points {
            eprintln!("n10_s4 measure {name}:   +{:.1}s alive {alive:?}", at.as_secs_f32());
        }
    };
    // M1: the turn is still open; the owner presses Stop.
    {
        let s = Scenario::start(Mode::Open, false);
        let before = s.capture(&["cli", "child", "grandchild"]);
        let t = Instant::now();
        let stop = s.owner_stop();
        after(t, Duration::from_secs(1));
        let one = s.alive();
        after(t, Duration::from_secs(2));
        report("M1 open turn + owner Stop", &s, before, stop, &[(Duration::from_secs(1), one), (Duration::from_secs(2), s.alive())]);
    }
    // M2: the turn is still open; the Coordinator stops the task.
    {
        let s = Scenario::start(Mode::Open, false);
        let before = s.capture(&["cli", "child", "grandchild"]);
        let t = Instant::now();
        let probe = std::thread::scope(|scope| {
            let early = scope.spawn(|| {
                after(t, Duration::from_secs(2));
                s.alive()
            });
            let stop = s.missions_stop(Duration::from_secs(5));
            (stop, early.join().unwrap())
        });
        after(t, Duration::from_secs(7));
        report("M2 open turn + Coordinator Stop", &s, before, format!("{:?}", probe.0), &[(Duration::from_secs(2), probe.1), (Duration::from_secs(7), s.alive())]);
    }
    // M3: the turn ended normally while its command still runs; the Coordinator stops the task.
    {
        let s = Scenario::start(Mode::End, false);
        let before = s.capture(&["cli", "child", "grandchild"]);
        s.wait_turn_end();
        eprintln!("n10_s4 measure M3: turn ended with status {}", s.status());
        let t = Instant::now();
        let stop = s.missions_stop(Duration::from_secs(5));
        after(t, Duration::from_secs(2));
        let two = s.alive();
        after(t, Duration::from_secs(7));
        report("M3 ended turn + Coordinator Stop", &s, before, format!("{stop:?}"), &[(Duration::from_secs(2), two), (Duration::from_secs(7), s.alive())]);
    }
    // M4: the turn ended normally while its command still runs; the owner presses Stop.
    {
        let s = Scenario::start(Mode::End, false);
        let before = s.capture(&["cli", "child", "grandchild"]);
        s.wait_turn_end();
        let t = Instant::now();
        let stop = s.owner_stop();
        after(t, Duration::from_secs(2));
        report("M4 ended turn + owner Stop", &s, before, stop, &[(Duration::from_secs(2), s.alive())]);
    }
}

/// The two Stops of the product: the owner's button and the Coordinator's
/// (a Missions task stop). Both stop the same turn.
#[derive(Clone, Copy, Debug)]
enum Stop {
    Owner,
    Coordinator,
}
impl Stop {
    fn press(self, s: &Scenario) -> String {
        match self {
            Stop::Owner => s.owner_stop(),
            // The Coordinator's escalation runs beside the 2 s check, as in the app.
            Stop::Coordinator => format!("{:?}", s.missions_stop(Duration::from_secs(5))),
        }
    }
}

/// Presses `stop` and returns the processes alive 2 s after the press.
fn alive_2s_after(s: &Scenario, stop: Stop) -> Vec<String> {
    let t = Instant::now();
    std::thread::scope(|scope| {
        let pressed = scope.spawn(|| stop.press(s));
        after(t, Duration::from_secs(2));
        let alive = s.alive();
        eprintln!("n10_s4 {stop:?}: 2 s after Stop alive {alive:?}");
        let answer = pressed.join().unwrap();
        eprintln!("n10_s4 {stop:?}: Stop answered {answer}");
        alive
    })
}

fn turn_alive(alive: &[String]) -> Vec<String> {
    alive.iter().filter(|p| p.starts_with("child ") || p.starts_with("grandchild ")).cloned().collect()
}

/// n10 NATIV (was S4.1, "Stop kills the turn's children within 2 s"): Stop
/// is the CLI's own interrupt; the turn's child and grandchild, the CLI and
/// the helper are all still alive 2 s later.
#[test]
fn n10_s4_01_stop_keeps_turn_children_and_the_cli() {
    let mut failures = Vec::new();
    for stop in [Stop::Owner, Stop::Coordinator] {
        let s = Scenario::start(Mode::Open, false);
        let before = s.capture(&["cli", "child", "grandchild"]);
        eprintln!("n10_s4_01 {stop:?}: before Stop {before:?}");
        let left = turn_alive(&alive_2s_after(&s, stop));
        let ended: Vec<&str> = ["helper", "cli", "child", "grandchild"].into_iter().filter(|l| !s.is_alive(l)).collect();
        if !ended.is_empty() {
            failures.push(format!("{stop:?} Stop ended {ended:?} (regula nativa: Stop = Esc al CLI-ului); turn's alive {left:?}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("; "));
}

/// Real stream-json order from Claude Code 2.1.336: accepted interrupt, then
/// error_during_execution. The result belongs to the stopped turn.
#[test]
fn n10_s4_claude_interrupt_error_keeps_cli_and_children_until_close() {
    let s = Scenario::start(Mode::InterruptedResult, false);
    let before = s.capture(&["cli", "child", "grandchild"]);
    let alive = alive_2s_after(&s, Stop::Owner);
    eprintln!("interrupt error: before {before:?}, after {alive:?}, status {}", s.status());
    assert!(s.dir.path().join("tail-sent").is_file(), "fixture did not send the result");
    assert_eq!(s.status(), "cancelled");
    assert_eq!(alive.len(), 4, "Stop ended the helper, CLI or descendants");
    assert!(s.runtime.execution_status(&s.ctx, &s.run).unwrap().retained);
    assert!(s.runtime.retained_event_count_for_tests(&s.run) > 0, "tail not consumed");
    let closed = Instant::now();
    s.runtime.revoke(&s.run).unwrap();
    after(closed, Duration::from_secs(2));
    assert!(s.alive().is_empty(), "close left {:?}", s.alive());
}

/// n10 NATIV (was S4.1 and #07: the turn's answer came while its command still ran (the
/// Coordinator saw it DONE); the command's detached grandchild still runs 2 s
/// after Stop, as in the CLI.
#[test]
fn n10_s4_02_stop_keeps_detached_grandchild() {
    let mut failures = Vec::new();
    for stop in [Stop::Owner, Stop::Coordinator] {
        let s = Scenario::start(Mode::End, false);
        let before = s.capture(&["cli", "child", "grandchild"]);
        s.wait_turn_end();
        eprintln!("n10_s4_02 {stop:?}: before Stop {before:?}, run {}", s.status());
        let left = turn_alive(&alive_2s_after(&s, stop));
        let ended: Vec<&str> = ["cli", "child", "grandchild"].into_iter().filter(|l| !s.is_alive(l)).collect();
        if !ended.is_empty() {
            failures.push(format!("{stop:?} Stop ended {ended:?} (regula nativa); turn's alive {left:?}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("; "));
}

/// S4.1, S4.5 and the ban on stopping the kept-alive CLI at each Stop: the
/// actor (helper and CLI) and a process started before the turn live on.
#[test]
fn n10_s4_03_stop_keeps_actor_and_older_processes() {
    let s = Scenario::start(Mode::Open, true);
    let before = s.capture(&["cli", "older", "child", "grandchild"]);
    eprintln!("n10_s4_03: before Stop {before:?}");
    let alive = alive_2s_after(&s, Stop::Owner);
    // n10 NATIV: nothing is ended, the turn's processes included.
    let missing: Vec<&str> = ["helper", "cli", "older", "child", "grandchild"].into_iter().filter(|l| !s.is_alive(l)).collect();
    assert!(missing.is_empty(), "2 s after Stop these were ended (regula nativa): {missing:?}; alive {alive:?}");
}

/// S4.3: closing the agent (its identity retired, as on close, archive or
/// delete) ends the whole Job: actor and every process in it.
#[test]
fn n10_s4_05_close_agent_terminates_whole_job() {
    let s = Scenario::start(Mode::End, true);
    let before = s.capture(&["cli", "older", "child", "grandchild"]);
    s.wait_turn_end();
    eprintln!("n10_s4_05: before close {before:?}");
    let t = Instant::now();
    let closed = s.runtime.revoke(&s.run);
    eprintln!("n10_s4_05: close answered {:?}", closed.as_ref().map(|_| "ok").map_err(|e| e.code.clone()));
    after(t, Duration::from_secs(2));
    let alive = s.alive();
    eprintln!("n10_s4_05: 2 s after close alive {alive:?}");
    assert!(alive.is_empty(), "closing the agent left processes of its Job alive: {alive:?}");
}

/// S4.6: a process with the same image name, outside the actor's Job, lives.
#[test]
fn n10_s4_06_outside_processes_survive() {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let mut failures = Vec::new();
    for stop in [Stop::Owner, Stop::Coordinator] {
        let s = Scenario::start(Mode::Open, false);
        s.capture(&["cli", "child", "grandchild"]);
        let outside = std::process::Command::new(format!(r"{system}\System32\WindowsPowerShell\v1.0\powershell.exe"))
            .args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 600"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        s.adopt(s4::Held::open("outside", outside.id()).unwrap());
        eprintln!("n10_s4_06 {stop:?}: outside powershell.exe pid {}", outside.id());
        alive_2s_after(&s, stop);
        if !s.is_alive("outside") {
            failures.push(format!("{stop:?} Stop ended a process outside the actor's Job"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("; "));
}

/// RV1 scenario 5: the turn's child keeps starting grandchildren (one every
/// 20 ms, each writing `gc <pid>`), so one is being started while the Stop
/// ends its parent. n10 NATIV: Stop is the CLI's interrupt, so 2 s after it
/// the child still runs (the S4.1 sweep and S4.2 are off). The test then ends
/// everything it made.
#[test]
fn n10_s4_21_spawning_child_keeps_running_after_stop() {
    let gc_pids = |s: &Scenario| -> Vec<u32> {
        std::fs::read_to_string(&s.pids)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.strip_prefix("gc ")?.trim().parse().ok())
            .collect()
    };
    let mut failures = Vec::new();
    for stop in [Stop::Owner, Stop::Coordinator] {
        let marker = format!("S4SPAWN{}{}", std::process::id(), stop as u8);
        let s = Scenario::start_spawning(&marker);
        s.capture(&["cli", "child"]);
        let began = Instant::now();
        while gc_pids(&s).len() < 3 {
            assert!(began.elapsed() < s4::PREPARATION, "preparation: the child started no grandchildren");
            std::thread::sleep(Duration::from_millis(50));
        }
        let before = gc_pids(&s).len();
        let t = Instant::now();
        let (alive, late) = std::thread::scope(|scope| {
            let pressed = scope.spawn(|| stop.press(&s));
            after(t, Duration::from_secs(2));
            let alive = s.alive();
            let late: Vec<u32> = gc_pids(&s)
                .into_iter()
                .filter(|pid| s4::Held::open("gc", *pid).is_some_and(|h| h.alive()))
                .collect();
            let answer = pressed.join().unwrap();
            eprintln!("n10_s4_21 {stop:?}: Stop answered {answer}");
            (alive, late)
        });
        eprintln!("n10_s4_21 {stop:?}: grandchildren started before Stop {before}, in all {}; 2 s after Stop alive {late:?}; ours {alive:?}", gc_pids(&s).len());
        let child = alive.iter().any(|p| p.starts_with("child "));
        if !child {
            failures.push(format!("{stop:?}: Stop ended the spawning child (regula nativa); {} grandchild(ren) alive", late.len()));
        }
        for pid in gc_pids(&s).into_iter().chain(s4::by_marker(&marker)) {
            if let Some(h) = s4::Held::open("late", pid) {
                h.kill();
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("; "));
}

#[test]
fn p27_delayed_interrupt_reply_is_not_a_confirmation() {
    use codevalanche_agent_runtime::runtime::run_trace;
    use serde_json::Value;
    use std::{fs, io::Write, net::TcpListener, sync::{mpsc, Arc, Mutex}};

    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let script = dir.path().join("late.ps1");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    fs::write(&script, r#"
$out = [Console]::Out
while (($line = [Console]::In.ReadLine()) -ne $null) {
    $frame = $line | ConvertFrom-Json
    if ($frame.type -eq 'user') {
        $out.WriteLine('{"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}')
        $out.Flush()
        $gate = [Net.Sockets.TcpClient]::new('127.0.0.1', __PORT__)
        $gate.ReceiveTimeout = 12000
    } elseif ($frame.type -eq 'control_request') {
        $response = @{type='control_response';response=@{subtype='success';request_id=$frame.request_id;response=@{}}}
        if ($frame.request.subtype -eq 'interrupt') {
            # Expire the original control request, then send another request's answer and a replay.
            if ($gate.GetStream().ReadByte() -ne 1) { throw 'Stop did not expire' }
            $gate.Dispose()
            $out.WriteLine('{"type":"control_response","response":{"request_id":"req_555555555555","subtype":"success"}}')
            $response.response.response = @{text='private-synthetic-response';accessToken='synthetic-key-do-not-record'}
            $out.WriteLine(($response | ConvertTo-Json -Depth 6 -Compress))
        }
        $out.WriteLine(($response | ConvertTo-Json -Depth 6 -Compress))
        $out.Flush()
    }
}
"#.replace("__PORT__", &addr.port().to_string())).unwrap();
    let actor = s4::Turn { helper: s4::helper(), script, cwd: dir.path().into(), helper_pid: Default::default() };
    let (_temp, runtime, mut ctx, run, _) = runtime_fixture::execution_fixture(Arc::new(actor), false);
    // The sink is the process's and the fixtures share their run ids: only
    // this test's own press is read.
    const PRESS: &str = "req_01020304aaaa";
    let rows = Arc::new(Mutex::new(Vec::new()));
    let output = rows.clone();
    let watched = run.clone();
    let (observed, replies) = mpsc::channel();
    run_trace::install(Arc::new(move |line| {
        let row: Value = serde_json::from_str(line).unwrap();
        if row["runId"] == watched && row["traceId"] == PRESS && row["step"].as_str().is_some_and(|s| s.starts_with("turn_stop.")) {
            let outcome = (row["step"] == "turn_stop.reply").then(|| row["outcome"].clone());
            output.lock().unwrap().push(row);
            if let Some(value) = outcome { let _ = observed.send(value); }
        }
    }));
    runtime.execute(&ctx, &run).unwrap();
    let (started, ready) = mpsc::channel();
    std::thread::spawn(move || { let _ = started.send(listener.accept()); });
    let (mut gate, _) = ready.recv_timeout(Duration::from_secs(30)).unwrap_or_else(|e| {
        let _ = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(1));
        panic!("scripted CLI did not start: {e}");
    }).unwrap();
    ctx.request_id = PRESS.into();
    runtime.cancel(&ctx, &run, "user").unwrap();
    let until = Instant::now() + Duration::from_secs(12);
    for expected in ["expired", "late", "duplicate"] {
        let outcome = replies.recv_timeout(until.saturating_duration_since(Instant::now()))
            .unwrap_or_else(|e| panic!("missing {expected} interrupt reply: {e}"));
        assert_eq!(outcome, expected);
        if expected == "expired" {
            gate.write_all(&[1]).expect("release the late interrupt reply");
        }
    }
    runtime.revoke(&run).unwrap();
    let rows = rows.lock().unwrap();
    assert!(rows.iter().any(|row| row["step"] == "turn_stop.provider" && row["outcome"] == "written"));
    let replies: Vec<_> = rows.iter().filter(|row| row["step"] == "turn_stop.reply").map(|row| {
        assert_eq!(row["traceId"], ctx.request_id);
        assert_eq!(row["provider"], "claude");
        assert_eq!(row["operation"], "interrupt");
        assert_eq!(row.as_object().unwrap().len(), 7);
        row["outcome"].as_str().unwrap()
    }).collect();
    assert_eq!(replies, ["expired", "late", "duplicate"]);
    let logged = serde_json::to_string(&*rows).unwrap();
    for forbidden in ["private-synthetic-response", "synthetic-key-do-not-record", "req_555555555555"] {
        assert!(!logged.contains(forbidden));
    }
}
