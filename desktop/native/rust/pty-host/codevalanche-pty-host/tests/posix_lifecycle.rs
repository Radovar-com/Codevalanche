#![cfg(unix)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

struct Host {
    child: Child,
    input: Option<ChildStdin>,
    frames: Receiver<Value>,
}

struct CollectFixture(u32);
impl Drop for CollectFixture {
    fn drop(&mut self) {
        unsafe {
            libc::kill(self.0 as libc::pid_t, libc::SIGKILL);
        }
    }
}

fn process_is_running(pid: u32) -> bool {
    let output = Command::new("/bin/ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let status = String::from_utf8_lossy(&output.stdout);
    !status.trim().is_empty() && !status.trim_start().starts_with('Z')
}
impl Host {
    fn new() -> Self {
        Self::started_by(&mut Command::new(env!(
            "CARGO_BIN_EXE_codevalanche-pty-host"
        )))
    }
    fn started_by(command: &mut Command) -> Self {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let input = child.stdin.take();
        let output = child.stdout.take().unwrap();
        let (tx, frames) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if tx.send(serde_json::from_str(&line).unwrap()).is_err() {
                    break;
                }
            }
        });
        let mut host = Self {
            child,
            input,
            frames,
        };
        host.send(json!({"type":"hello","protocolVersion":3,"client":"native-posix-test"}));
        assert_eq!(host.next()["type"], "hello_ack");
        host
    }
    fn send(&mut self, value: Value) {
        writeln!(self.input.as_mut().unwrap(), "{value}").unwrap();
    }
    fn next(&self) -> Value {
        self.frames
            .recv_timeout(Duration::from_secs(5))
            .expect("host response")
    }
    fn until(&self, kind: &str) -> Value {
        loop {
            let value = self.next();
            if value["type"] == kind {
                return value;
            }
        }
    }
    fn open(&mut self, script: &str) -> Value {
        self.send(json!({"type":"open","id":1,"command":"/bin/sh","args":["-c",script],"cols":80,"rows":24,"env":[["PATH","/usr/bin:/bin"]]}));
        self.until("opened")
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        self.input.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn posix_terminal_opens_before_output_and_accepts_input_and_resize() {
    let mut host = Host::new();
    let opened = host.open("read answer; printf 'answer=%s' \"$answer\"");
    let session = opened["sessionId"].as_str().unwrap();
    host.send(json!({"type":"resize","id":2,"sessionId":session,"cols":100,"rows":40}));
    assert_eq!(host.until("ack")["id"], 2);
    host.send(json!({"type":"write","id":3,"sessionId":session,"dataBase64":"aGVsbG8K"}));
    let mut bytes = Vec::new();
    loop {
        let frame = host.next();
        if frame["type"] == "output" {
            bytes.extend(
                codevalanche_pty_protocol::base64::decode(frame["dataBase64"].as_str().unwrap())
                    .unwrap(),
            );
        }
        if frame["type"] == "exited" {
            break;
        }
    }
    assert!(String::from_utf8_lossy(&bytes).contains("answer=hello"));
}

/// 23 Dec 2026: with the app started in the background by a script, Ctrl+C
/// stopped nothing, and the command went only at the forced stop, seconds later.
#[test]
fn a_shell_hears_the_signals_the_app_was_started_without() {
    use std::os::unix::process::CommandExt;
    let mut command = Command::new(env!("CARGO_BIN_EXE_codevalanche-pty-host"));
    unsafe {
        command.pre_exec(|| {
            libc::signal(libc::SIGINT, libc::SIG_IGN);
            let mut blocked = std::mem::zeroed();
            libc::sigemptyset(&mut blocked);
            libc::sigaddset(&mut blocked, libc::SIGQUIT);
            libc::sigprocmask(libc::SIG_BLOCK, &blocked, std::ptr::null_mut());
            Ok(())
        });
    }
    for signal in ["INT", "QUIT"] {
        let mut host = Host::started_by(&mut command);
        host.open(&format!(
            "/bin/sh -c 'kill -{signal} $$; echo deaf'; echo end"
        ));
        let mut bytes = Vec::new();
        loop {
            let frame = host.next();
            if frame["type"] == "output" {
                let data = frame["dataBase64"].as_str().unwrap();
                bytes.extend(codevalanche_pty_protocol::base64::decode(data).unwrap());
            }
            if frame["type"] == "exited" {
                break;
            }
        }
        assert!(
            !String::from_utf8_lossy(&bytes).contains("deaf"),
            "{signal} did not reach the command"
        );
    }
}

#[test]
fn killing_the_host_still_collects_the_shell_through_the_guardian() {
    let mut host = Host::new();
    let opened = host.open("sleep 30");
    let pid = opened["pid"].as_u64().unwrap();
    host.child.kill().unwrap();
    host.child.wait().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success()
    {
        assert!(Instant::now() < deadline, "shell {pid} survived host death");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn eof_collects_the_shell_and_ends_the_host() {
    let mut host = Host::new();
    let opened = host.open("sleep 30");
    host.input.take();
    let deadline = Instant::now() + Duration::from_secs(5);
    while host.child.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "host ignored EOF");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!Command::new("/bin/kill")
        .args(["-0", &opened["pid"].to_string()])
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success());
}

#[test]
fn host_death_collects_a_background_job_in_a_separate_group() {
    let mut host = Host::new();
    host.open("set -m; sleep 30 & printf 'BACKGROUND=%s\\n' $!; wait");
    let mut bytes = String::new();
    let background = loop {
        let output = host.until("output");
        bytes.push_str(&String::from_utf8_lossy(
            &codevalanche_pty_protocol::base64::decode(output["dataBase64"].as_str().unwrap())
                .unwrap(),
        ));
        if let Some(pid) = bytes
            .split("BACKGROUND=")
            .nth(1)
            .and_then(|tail| tail.split_whitespace().next())
            .and_then(|pid| pid.parse::<u32>().ok())
        {
            break pid;
        }
    };
    host.child.kill().unwrap();
    host.child.wait().unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while process_is_running(background) {
        if Instant::now() >= deadline {
            let _ = Command::new("/bin/kill")
                .args(["-KILL", &background.to_string()])
                .status();
            panic!("background job survived its terminal guardian");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn interrupt_and_terminate_keep_the_interactive_shell_available() {
    let mut host = Host::new();
    let opened = host.open("exec /bin/sh -i");
    let session = opened["sessionId"].as_str().unwrap();
    let write = |host: &mut Host, id, text: &str| {
        host.send(json!({"type":"write","id":id,"sessionId":session,"dataBase64":codevalanche_pty_protocol::base64::encode(text.as_bytes())}))
    };
    write(&mut host, 2, "sleep 30\n");
    assert_eq!(host.until("ack")["id"], 2);
    // Wait until the shell has handed the terminal to the foreground job.
    std::thread::sleep(Duration::from_millis(100));
    host.send(json!({"type":"interrupt","id":3,"sessionId":session}));
    assert_eq!(host.until("ack")["id"], 3);
    // The forced stop answers a Ctrl+C this same command did not obey.
    write(&mut host, 4, "sh -c 'trap \"\" INT; exec sleep 30'\n");
    assert_eq!(host.until("ack")["id"], 4);
    std::thread::sleep(Duration::from_millis(100));
    host.send(json!({"type":"interrupt","id":5,"sessionId":session}));
    assert_eq!(host.until("ack")["id"], 5);
    host.send(json!({"type":"terminate","id":6,"sessionId":session}));
    assert!(host.until("terminated")["terminated"].as_u64().unwrap() >= 1);
    write(&mut host, 7, "printf 'STILL_AVAILABLE\\n'\n");
    let mut text = String::new();
    loop {
        let output = host.until("output");
        text.push_str(&String::from_utf8_lossy(
            &codevalanche_pty_protocol::base64::decode(output["dataBase64"].as_str().unwrap())
                .unwrap(),
        ));
        if text.contains("STILL_AVAILABLE\r\n") {
            break;
        }
    }
}

#[test]
fn close_confirms_only_after_a_background_job_has_stopped() {
    let mut host = Host::new();
    let opened = host.open("set -m; trap '' HUP; sleep 30 & printf 'BACKGROUND=%s\\n' $!; wait");
    let mut bytes = String::new();
    let background = loop {
        let output = host.until("output");
        bytes.push_str(&String::from_utf8_lossy(
            &codevalanche_pty_protocol::base64::decode(output["dataBase64"].as_str().unwrap())
                .unwrap(),
        ));
        if let Some(pid) = bytes
            .split("BACKGROUND=")
            .nth(1)
            .and_then(|tail| tail.split_whitespace().next())
            .and_then(|pid| pid.parse::<u32>().ok())
        {
            break pid;
        }
    };
    let _collect_fixture = CollectFixture(background);
    assert!(process_is_running(background));
    host.send(json!({"type":"close","id":2,"sessionId":opened["sessionId"]}));
    assert_eq!(host.until("closed")["id"], 2);
    assert!(
        !process_is_running(background),
        "close acknowledged a running background job"
    );
}

/// Linux can impose a resource limit on the already-running guardian, after
/// a real background job exists. This requires an unprivileged test runner:
/// Linux deliberately does not enforce RLIMIT_NPROC for root.
#[cfg(target_os = "linux")]
#[test]
fn close_refuses_to_confirm_cleanup_when_the_guardian_cannot_spawn_cleanup_tools() {
    assert_ne!(
        unsafe { libc::geteuid() },
        0,
        "run this fault-injection test as an unprivileged user"
    );
    let mut host = Host::new();
    host.send(json!({"type":"open","id":1,"command":"/bin/bash",
        "args":["-c", "set -m; trap '' HUP; /bin/sleep 30 & printf 'BACKGROUND=%s\\n' $!; wait"],
        "cols":80,"rows":24,"env":[["PATH","/usr/bin:/bin"]]}));
    let opened = host.until("opened");
    let mut bytes = String::new();
    let background = loop {
        let output = host.until("output");
        bytes.push_str(&String::from_utf8_lossy(
            &codevalanche_pty_protocol::base64::decode(output["dataBase64"].as_str().unwrap())
                .unwrap(),
        ));
        if let Some(pid) = bytes
            .split("BACKGROUND=")
            .nth(1)
            .and_then(|tail| tail.split_whitespace().next())
            .and_then(|pid| pid.parse::<u32>().ok())
        {
            break pid;
        }
    };
    let _collect_fixture = CollectFixture(background);
    assert!(process_is_running(background));
    let output = Command::new("/bin/ps")
        .args(["--ppid", &host.child.id().to_string(), "-o", "pid="])
        .output()
        .unwrap();
    assert!(output.status.success());
    let guardians: Vec<libc::pid_t> = String::from_utf8(output.stdout)
        .unwrap()
        .split_whitespace()
        .map(|pid| pid.parse().unwrap())
        .collect();
    assert_eq!(guardians.len(), 1);
    let exhausted = libc::rlimit64 {
        rlim_cur: 0,
        rlim_max: 0,
    };
    assert_eq!(
        unsafe {
            libc::prlimit64(
                guardians[0],
                libc::RLIMIT_NPROC,
                &exhausted,
                std::ptr::null_mut(),
            )
        },
        0
    );
    host.send(json!({"type":"close","id":2,"sessionId":opened["sessionId"]}));
    let response = loop {
        let response = host.next();
        assert_ne!(
            response["type"], "exited",
            "unconfirmed cleanup must not advertise a settled exit"
        );
        if response["id"] == 2 && (response["type"] == "closed" || response["type"] == "error") {
            break response;
        }
    };
    assert_eq!(
        response["type"],
        "error",
        "{response}; background alive: {}",
        process_is_running(background)
    );
    assert_eq!(response["code"], "terminate_failed");
}

/// One interactive shell whose commands report themselves on the screen.
struct Terminal {
    host: Host,
    session: String,
    screen: String,
    next_id: u64,
}

impl Terminal {
    fn open() -> Self {
        let mut host = Host::new();
        let session = host.open("PS1=; exec /bin/sh -i")["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        Self {
            host,
            session,
            screen: String::new(),
            next_id: 2,
        }
    }
    fn ask(&mut self, mut frame: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        frame["id"] = json!(id);
        frame["sessionId"] = json!(self.session);
        self.host.send(frame);
        loop {
            let answer = self.host.next();
            self.show(&answer);
            if answer["id"] == id {
                return answer;
            }
        }
    }
    fn show(&mut self, frame: &Value) {
        if frame["type"] == "output" {
            let data = frame["dataBase64"].as_str().unwrap();
            self.screen.push_str(&String::from_utf8_lossy(
                &codevalanche_pty_protocol::base64::decode(data).unwrap(),
            ));
        }
    }
    fn type_text(&mut self, text: &str) {
        let data = codevalanche_pty_protocol::base64::encode(text.as_bytes());
        assert_eq!(self.ask(json!({"type":"write","dataBase64":data}))["type"], "ack");
    }
    fn wait_for(&mut self, text: &str) {
        while !self.screen.contains(text) {
            let frame = self.host.next();
            self.show(&frame);
        }
    }
    fn ctrl_c(&mut self) {
        assert_eq!(self.ask(json!({"type":"interrupt"}))["type"], "ack");
    }
    fn forced_stop(&mut self) -> Value {
        self.ask(json!({"type":"terminate"}))["terminated"].clone()
    }
}

/// A command that says it started, says when it hears Ctrl+C, and goes on. The
/// shell computes the words, so the echo of the typed line never matches.
fn stubborn(name: &str) -> String {
    format!("sh -c 'trap \"echo {name}_heard_$((1+1))\" INT; echo {name}_up_$((1+1)); while :; do sleep 0.05; done'\n")
}

/// Astra, audit 5 (23 Dec 2026): the forced stop was tied to the tab. Ctrl+C on
/// one command, then a first Ctrl+C on the next one, killed the next one.
#[test]
fn a_command_started_after_the_ctrl_c_gets_a_ctrl_c_and_never_the_forced_stop() {
    let mut terminal = Terminal::open();
    terminal.type_text("sh -c 'echo first_up_$((1+1)); exec sleep 30'\n");
    terminal.wait_for("first_up_2");
    terminal.ctrl_c();
    terminal.type_text(&stubborn("second"));
    terminal.wait_for("second_up_2");
    assert_eq!(terminal.forced_stop(), 0, "{}", terminal.screen);
    terminal.wait_for("second_heard_2");
    // That was the new command's own Ctrl+C: the next request may force it.
    assert!(terminal.forced_stop().as_u64().unwrap() >= 1);
}

#[test]
fn a_command_typed_ahead_of_the_ctrl_c_is_a_new_command_too() {
    let mut terminal = Terminal::open();
    terminal.type_text("sh -c 'echo first_up_$((1+1)); exec sleep 30'\n");
    terminal.wait_for("first_up_2");
    terminal.type_text(&stubborn("second"));
    terminal.ctrl_c();
    terminal.wait_for("second_up_2");
    assert_eq!(terminal.forced_stop(), 0, "{}", terminal.screen);
    terminal.wait_for("second_heard_2");
}

/// A shell inside the terminal's shell, a remote one or an interpreter runs the
/// next command in the same process: the Enter that sent it is what tells.
#[test]
fn a_line_sent_after_the_ctrl_c_withdraws_the_forced_stop() {
    let mut terminal = Terminal::open();
    terminal.type_text("sh -c 'trap \"echo inner_heard_$((1+1))\" INT; echo inner_up_$((1+1)); while :; do read line; echo ran_$line; done'\n");
    terminal.wait_for("inner_up_2");
    terminal.ctrl_c();
    terminal.wait_for("inner_heard_2");
    terminal.type_text("next\n");
    terminal.wait_for("ran_next");
    assert_eq!(terminal.forced_stop(), 0, "{}", terminal.screen);
}

#[test]
fn the_same_command_that_ignored_the_ctrl_c_is_forced_to_stop() {
    let mut terminal = Terminal::open();
    terminal.type_text(&stubborn("only"));
    terminal.wait_for("only_up_2");
    // A held key repeats the Ctrl+C: still the same command.
    for _ in 0..5 {
        terminal.ctrl_c();
    }
    terminal.wait_for("only_heard_2");
    assert!(terminal.forced_stop().as_u64().unwrap() >= 1);
    terminal.type_text("echo shell_is_back_$((1+1))\n");
    terminal.wait_for("shell_is_back_2");
}

#[test]
fn a_ctrl_c_in_one_terminal_forces_nothing_in_another() {
    let (mut one, mut two) = (Terminal::open(), Terminal::open());
    for (terminal, name) in [(&mut one, "one"), (&mut two, "two")] {
        terminal.type_text(&stubborn(name));
        terminal.wait_for(&format!("{name}_up_2"));
    }
    one.ctrl_c();
    one.wait_for("one_heard_2");
    assert_eq!(two.forced_stop(), 0, "{}", two.screen);
    two.wait_for("two_heard_2");
    assert!(one.forced_stop().as_u64().unwrap() >= 1);
}
