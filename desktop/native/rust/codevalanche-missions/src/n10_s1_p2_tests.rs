//! n10 S1 p2 (Sol S1-P2-A01, RV2-S1 round 10): a hook of the owner's that
//! leaves a background process holding git's output does not hold the
//! delivery or the candidate commit. Git's exit code and `HEAD == C` decide
//! the result as before; the background process is not stopped by the app
//! (the test stops its own child at the end).
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::n10_s1_tests::{executable, git, head, lab, write, Lab};
use serde_json::json;

const HOOK_LIMIT: Duration = Duration::from_secs(2);
/// The hook limit, the drain grace (2 s) and slack for a loaded machine;
/// far under the 25 s the background child holds the output.
const BUDGET: Duration = Duration::from_secs(9);

fn real_base(lab: &Lab) {
    let base = crate::merge::worktree_base(lab.wt.to_str().unwrap(), None, None).unwrap();
    let key = lab.id.clone();
    lab.missions.store.update_project(super::WS, move |p| {
        p.settings.merge_reference = Some(base["reference"].clone());
        p.settings.agent_merges.insert(key.clone(), json!({"base": base.clone()}));
        Ok(())
    }).unwrap();
}

/// The owner's hook `name`: starts a child that keeps the hook's output
/// (`keeps`) or closes it at once, appends the child's pid (one line per
/// run of the hook, so a second commit never hides the first child), exits 0.
fn hook(lab: &Lab, name: &str, keeps: bool) -> PathBuf {
    let hooks = lab.dir.path().join("hooks");
    let pid = lab.dir.path().join(format!("{name}.pid"));
    let pid_sh = crate::engine_tests::sh_path(&pid);
    let child = if keeps {
        format!("sh -c 'echo $$ >> \"{pid_sh}\"; exec sleep 25' &")
    } else {
        format!("sh -c 'echo $$ >> \"{pid_sh}\"; exec sleep 25' >/dev/null 2>&1 </dev/null &")
    };
    write(&hooks.join(name), &format!("#!/bin/sh\n{child}\nexit 0\n"));
    executable(&hooks.join(name));
    git(&lab.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    pid
}

/// Sol #29 R29-T01: a hook's child known by its physical identity: its pid
/// and its start time (`/proc/<pid>/stat` field 22), read while its own pid
/// file names it and its command is this test's (`sh`, then `sleep`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Child {
    pid: u32,
    started: u64,
}

/// `(command, state, start time)` of `pid`, from `/proc/<pid>/stat`.
fn stat(pid: u32) -> Option<(String, char, u64)> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (open, close) = (text.find('(')?, text.rfind(')')?);
    let fields: Vec<&str> = text[close + 1..].split_whitespace().collect();
    // After the command: field 3 (state) is index 0, field 22 (start time) index 19.
    Some((text[open + 1..close].to_owned(), fields.first()?.chars().next()?, fields.get(19)?.parse().ok()?))
}

impl Child {
    fn of(pid: u32) -> Option<Self> {
        let (command, _, started) = stat(pid)?;
        matches!(command.as_str(), "sh" | "sleep").then_some(Child { pid, started })
    }
    /// The same process (same start time), and running: a zombie that was
    /// stopped but not reaped yet is not a running service.
    fn running(&self) -> bool {
        matches!(stat(self.pid), Some((_, state, started)) if started == self.started && !matches!(state, 'Z' | 'X'))
    }
    /// Stops only this process: its identity is checked right before.
    fn stop(&self) {
        if self.running() {
            let _ = std::process::Command::new("kill").args(["-KILL", &self.pid.to_string()]).status();
        }
    }
}

/// The hook's children, stopped when this goes out of scope, also when an
/// assertion of the test panics first.
struct Children(Vec<Child>);

impl Children {
    fn ran(&self) -> bool {
        !self.0.is_empty()
    }
    fn any_running(&self) -> bool {
        self.0.iter().any(Child::running)
    }
}

impl Drop for Children {
    fn drop(&mut self) {
        for child in &self.0 {
            child.stop();
        }
    }
}

/// Waits (bounded) for the pid file, so the precondition is real, and takes
/// every child it names by identity, at once.
fn children_of(pid: &Path) -> Children {
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        let ids: Vec<u32> = std::fs::read_to_string(pid).unwrap_or_default().lines().filter_map(|l| l.trim().parse().ok()).collect();
        if !ids.is_empty() {
            return Children(ids.into_iter().filter_map(Child::of).collect());
        }
        std::thread::yield_now();
    }
    Children(vec![])
}

/// R29-T01 witness: a child that was stopped but not reaped yet is a zombie;
/// `/proc/<pid>` still exists, but it is not a running service.
#[cfg(unix)]
#[test]
fn n10_r29_t01_a_stopped_unreaped_child_is_not_running() {
    let mut sleeper = std::process::Command::new("sleep").arg("25").spawn().unwrap();
    let child = Children(vec![Child::of(sleeper.id()).expect("the sleeper is ours")]);
    assert!(child.any_running());
    let _ = std::process::Command::new("kill").args(["-KILL", &sleeper.id().to_string()]).status();
    let until = Instant::now() + Duration::from_secs(5);
    while stat(sleeper.id()).is_some_and(|(_, state, _)| state != 'Z') && Instant::now() < until {
        std::thread::yield_now();
    }
    assert!(Path::new(&format!("/proc/{}", sleeper.id())).exists(), "precondition: the zombie is still in /proc");
    assert!(!child.any_running(), "a zombie is not a running service");
    let _ = sleeper.wait();
}

/// R29-T01: a probe's children are stopped also when an assertion panics
/// before the end of the test.
#[cfg(unix)]
#[test]
fn n10_r29_t01_children_are_stopped_when_the_test_panics() {
    let mut sleeper = std::process::Command::new("sleep").arg("25").spawn().unwrap();
    let child = Child::of(sleeper.id()).expect("the sleeper is ours");
    let outcome = std::panic::catch_unwind(move || {
        let _children = Children(vec![child]);
        panic!("an assertion of the probe fails");
    });
    assert!(outcome.is_err());
    let until = Instant::now() + Duration::from_secs(5);
    while child.running() && Instant::now() < until {
        std::thread::yield_now();
    }
    assert!(!child.running(), "the guard stopped the child on the panic");
    let _ = sleeper.wait();
}

#[cfg(unix)]
#[test]
fn n10_s1_p2_a_post_merge_child_holding_the_output_does_not_hold_the_delivery() {
    let lab = lab();
    let pid = hook(&lab, "post-merge", true);
    real_base(&lab);
    crate::merge::set_hook_timeout_for_tests(&lab.main, HOOK_LIMIT);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let started = Instant::now();
    lab.pass();
    let took = started.elapsed();
    let children = children_of(&pid);
    let still_running = children.any_running();
    assert!(took < BUDGET, "the delivery waited {took:?} for the hook's background child");
    assert_ne!(head(&lab.main), lab.x, "the folder is on the merge");
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert!(still_running, "precondition and promise: the hook's child was not stopped by the app");
}

#[cfg(unix)]
#[test]
fn n10_s1_p2_a_post_commit_child_holding_the_output_does_not_hold_the_candidate() {
    let lab = lab();
    let pid = hook(&lab, "post-commit", true);
    real_base(&lab);
    crate::merge::set_hook_timeout_for_tests(&lab.main, HOOK_LIMIT);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let started = Instant::now();
    lab.pass();
    let took = started.elapsed();
    let children = children_of(&pid);
    assert!(children.ran(), "precondition: the owner's post-commit hook ran for the candidate");
    assert!(took < BUDGET, "the candidate waited {took:?} for the hook's background child");
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
}

/// Control: a child that closes the output at once changes nothing.
#[cfg(unix)]
#[test]
fn n10_s1_p2_a_child_that_closes_the_output_delivers_as_before() {
    let lab = lab();
    let pid = hook(&lab, "post-merge", false);
    real_base(&lab);
    crate::merge::set_hook_timeout_for_tests(&lab.main, HOOK_LIMIT);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let started = Instant::now();
    lab.pass();
    let took = started.elapsed();
    let _children = children_of(&pid);
    assert!(took < BUDGET, "{took:?}");
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
}

/// RV2-S1 round 11 N1: once `git_run` took a pipe's output and returned, the
/// reader drains on (the background process is not blocked) but keeps
/// nothing: a chatty process the hook left must not fill the app's memory.
#[cfg(unix)]
#[test]
fn n10_s1_p2_n1_the_reader_keeps_nothing_once_the_output_was_taken() {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let dir = tempfile::tempdir().unwrap();
    let wrote = dir.path().join("wrote");
    let script = format!(
        "printf early; sleep 1.5; head -c 4000000 /dev/zero; : > '{}'; sleep 5",
        wrote.display()
    );
    let mut child = Command::new("sh").args(["-c", &script]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
    let reader = crate::merge::drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let buffer = reader.buffer();
    let taken = reader.wait(Some(Instant::now() + Duration::from_millis(800)));
    assert_eq!(taken, b"early", "the output read before the return is what the caller gets");
    // The 4 MB can be written only because the reader still drains the pipe.
    let deadline = Instant::now() + Duration::from_secs(20);
    while !wrote.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let wrote_all = wrote.exists();
    let kept = buffer.upgrade().map_or(0, |b| b.lock().unwrap_or_else(|p| p.into_inner()).len());
    let _ = child.kill();
    let _ = child.wait();
    assert!(wrote_all, "precondition: the process wrote its 4 MB after the return");
    assert!(kept < 64 * 1024, "the reader kept {kept} bytes after the output was taken");
}
