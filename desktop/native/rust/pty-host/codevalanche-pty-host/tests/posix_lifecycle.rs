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
        let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-pty-host"))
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
    write(&mut host, 4, "sleep 30\n");
    assert_eq!(host.until("ack")["id"], 4);
    std::thread::sleep(Duration::from_millis(100));
    host.send(json!({"type":"terminate","id":5,"sessionId":session}));
    assert!(host.until("terminated")["terminated"].as_u64().unwrap() >= 1);
    write(&mut host, 6, "printf 'STILL_AVAILABLE\\n'\n");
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
