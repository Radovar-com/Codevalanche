//! Actual helper protocol and cleanup tests for the explicit native POSIX lane.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const HELPER: &str = env!("CARGO_BIN_EXE_astra122-backing-control-scope");
const DEADLINE: Duration = Duration::from_secs(3);

struct Running {
    child: Child,
    lines: Receiver<String>,
    output_done: Receiver<()>,
    errors: Receiver<String>,
}
impl Running {
    fn start(command: &mut Command) -> Self {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("fixture helper spawns");
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (send_line, lines) = mpsc::channel();
        let (send_done, output_done) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().take(16) {
                match line {
                    Ok(line) => {
                        if send_line.send(line).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = send_done.send(());
        });
        let (send_error, errors) = mpsc::channel();
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.take(16384).read_to_string(&mut text);
            let _ = send_error.send(text);
        });
        Self {
            child,
            lines,
            output_done,
            errors,
        }
    }
    fn line(&self) -> String {
        self.lines
            .recv_timeout(DEADLINE)
            .expect("bounded protocol frame")
    }
    fn finish(&mut self) -> (ExitStatus, String) {
        let deadline = Instant::now() + DEADLINE;
        let status = loop {
            if let Some(status) = self.child.try_wait().expect("owned helper status") {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "helper must finish before its protocol deadline"
            );
            std::thread::sleep(Duration::from_millis(5));
        };
        let errors = self
            .errors
            .recv_timeout(Duration::from_millis(500))
            .expect("bounded stderr EOF");
        self.output_done
            .recv_timeout(Duration::from_millis(500))
            .expect("bounded stdout EOF");
        (status, errors)
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            // Do not hang an error path waiting for a misbehaving fixture.
            let deadline = Instant::now() + Duration::from_millis(500);
            while !matches!(self.child.try_wait(), Ok(Some(_))) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

struct Tree {
    directory: PathBuf,
    marker: PathBuf,
}
impl Tree {
    fn new(label: &str) -> Self {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "astra122-scope-{label}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir(&directory).unwrap();
        let marker = directory.join("owned-pids");
        Self { directory, marker }
    }
    fn command(&self, startup: &str) -> Command {
        // No value is interpolated into shell source. The marker is argv[1].
        let script = "/bin/sleep 60 & helper=$!; printf '%s\\n%s\\n' \"$$\" \"$helper\" > \"$1\"; printf '%s\\n' \"$2\"; wait";
        let mut command = Command::new(HELPER);
        command
            .args(["/bin/sh", "-c", script, "scope-protocol"])
            .arg(&self.marker)
            .arg(startup)
            .env_clear();
        command
    }
    fn pids(&self) -> Vec<u32> {
        fs::read_to_string(&self.marker)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.parse::<u32>().ok())
            .filter(|pid| *pid > 1)
            .collect()
    }
    fn marked(&self) -> Vec<u32> {
        let deadline = Instant::now() + DEADLINE;
        loop {
            let pids = self.pids();
            if pids.len() == 2 {
                return pids;
            }
            assert!(
                Instant::now() < deadline,
                "root and grandchild must announce their actual PIDs"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
impl Drop for Tree {
    fn drop(&mut self) {
        for pid in self.pids() {
            if state(pid).is_some_and(|state| state != 'Z' && state != 'X') {
                if let Ok(mut killer) = Command::new("/bin/kill")
                    .args(["-KILL", &pid.to_string()])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    let deadline = Instant::now() + Duration::from_millis(500);
                    while !matches!(killer.try_wait(), Ok(Some(_))) && Instant::now() < deadline {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    let _ = killer.kill();
                    let _ = killer.try_wait();
                }
            }
        }
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn state(pid: u32) -> Option<char> {
    if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
        return stat
            .rsplit_once(')')
            .and_then(|(_, fields)| fields.split_whitespace().next())
            .and_then(|value| value.chars().next());
    }
    let mut command = Command::new("/bin/ps");
    command.args(["-o", "stat=", "-p", &pid.to_string()]);
    let mut probe = Running::start(&mut command);
    let _ = probe.finish();
    probe
        .lines
        .try_iter()
        .find_map(|line| line.trim().chars().next())
}

fn assert_collected(pids: &[u32]) {
    let deadline = Instant::now() + DEADLINE;
    loop {
        let root_reaped = state(pids[0]).is_none();
        let helper_stopped = state(pids[1]).is_none_or(|state| state == 'Z' || state == 'X');
        if root_reaped && helper_stopped {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "scope cleanup must reap owned root {} and stop ordinary grandchild {}",
            pids[0],
            pids[1]
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn missing_child_program_is_a_typed_exit_two() {
    let mut command = Command::new(HELPER);
    command.env_clear();
    let mut helper = Running::start(&mut command);
    let (status, error) = helper.finish();
    assert_eq!(status.code(), Some(2));
    assert!(
        error.contains("backing control scope fixture: missing child program"),
        "{error}"
    );
    assert!(
        helper.lines.try_iter().next().is_none(),
        "a refused helper must emit no startup or success frame"
    );
}

#[test]
fn malformed_startup_refuses_and_cleans_its_actual_process_tree() {
    let tree = Tree::new("malformed");
    let mut helper = Running::start(&mut tree.command("not-a-startup-identity"));
    let pids = tree.marked();
    let (status, error) = helper.finish();
    assert_eq!(status.code(), Some(2));
    assert!(
        error.contains("native child emitted no startup identity"),
        "{error}"
    );
    assert!(
        helper.lines.try_iter().next().is_none(),
        "malformed startup must emit no success frame"
    );
    assert_collected(&pids);
}

#[test]
fn release_byte_drops_the_public_job_while_child_is_retained() {
    let tree = Tree::new("release");
    let mut helper = Running::start(&mut tree.command("{\"fixture\":\"ready\"}"));
    let pids = tree.marked();
    let startup = helper.line();
    assert!(
        startup.contains(&format!("\"scopeRootPid\":{}", pids[0])),
        "{startup}"
    );
    assert!(
        startup.contains("\"startup\":{\"fixture\":\"ready\"}"),
        "{startup}"
    );
    assert!(state(pids[0]).is_some_and(|state| state != 'Z' && state != 'X'));
    assert!(state(pids[1]).is_some_and(|state| state != 'Z' && state != 'X'));
    helper
        .child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(b"x")
        .unwrap();
    let dropped = helper.line();
    assert!(
        dropped.contains("\"scopeDropped\":true,\"exitObserved\":true"),
        "{dropped}"
    );
    assert!(
        dropped.contains(&format!("\"scopeRootPid\":{}", pids[0])),
        "{dropped}"
    );
    let (status, error) = helper.finish();
    assert!(status.success(), "{status}: {error}");
    assert!(error.is_empty(), "{error}");
    assert_collected(&pids);
}
