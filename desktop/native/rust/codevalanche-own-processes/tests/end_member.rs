//! Real processes: the test process is the root, its children are members.
use codevalanche_own_processes::{end_member, own_tree, CpuSampler, EndRefusal, Identity};
use std::{
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

/// A child that waits about 30 s doing nothing, then exits by itself.
fn sleeper() -> Child {
    #[cfg(windows)]
    let mut command = {
        let mut c = Command::new("ping");
        c.args(["-n", "30", "127.0.0.1"]);
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = Command::new("sleep");
        c.arg("30");
        c
    };
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("spawn sleeper")
}

struct Reap(Child);
impl Drop for Reap {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn identity_of(pid: u32) -> Identity {
    let root = std::process::id();
    own_tree(root)
        .unwrap()
        .into_iter()
        .find(|p| p.identity.pid == pid)
        .unwrap_or_else(|| panic!("child {pid} is not in the tree of {root}"))
        .identity
}

fn exits_within(child: &mut Child, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if child.try_wait().unwrap().is_some() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
fn the_tree_holds_the_root_and_its_child_measured() {
    let child = Reap(sleeper());
    let tree = own_tree(std::process::id()).unwrap();
    assert_eq!(tree[0].identity.pid, std::process::id());
    assert_eq!(tree[0].parent_pid, None);
    let member = tree.iter().find(|p| p.identity.pid == child.0.id()).expect("child listed");
    assert_eq!(member.parent_pid, Some(std::process::id()));
    assert!(member.memory_bytes > 0);
    assert!(member.started_at_ms >= tree[0].started_at_ms);
    let mut sampler = CpuSampler::new();
    assert!(sampler.sample(&tree, Instant::now()).iter().all(Option::is_none));
}

#[test]
fn an_own_child_is_ended() {
    let mut child = Reap(sleeper());
    let identity = identity_of(child.0.id());
    assert_eq!(end_member(std::process::id(), identity, |_, _| false), Ok(()));
    assert!(exits_within(&mut child.0, Duration::from_secs(5)), "the child still runs");
}

#[test]
fn a_start_time_that_does_not_match_is_refused() {
    let mut child = Reap(sleeper());
    let mut identity = identity_of(child.0.id());
    identity.birth += 1;
    assert_eq!(end_member(std::process::id(), identity, |_, _| false), Err(EndRefusal::StartMismatch));
    assert!(child.0.try_wait().unwrap().is_none(), "a refused end ended the child");
}

#[test]
fn the_app_itself_is_refused() {
    let root = std::process::id();
    let identity = identity_of(root);
    assert_eq!(end_member(root, identity, |_, _| false), Err(EndRefusal::Root));
}

#[test]
fn a_protected_member_is_refused() {
    let mut child = Reap(sleeper());
    let identity = identity_of(child.0.id());
    let pid = identity.pid;
    assert_eq!(end_member(std::process::id(), identity, |p, _| p.identity.pid == pid), Err(EndRefusal::Protected));
    assert!(child.0.try_wait().unwrap().is_none(), "a protected child was ended");
}

#[test]
fn a_process_outside_the_tree_is_refused() {
    // Two siblings: with one as the root, the other is outside its tree.
    let root = Reap(sleeper());
    let mut other = Reap(sleeper());
    let identity = identity_of(other.0.id());
    assert_eq!(end_member(root.0.id(), identity, |_, _| false), Err(EndRefusal::OutsideTree));
    assert!(other.0.try_wait().unwrap().is_none(), "a process outside the tree was ended");
}

#[test]
fn a_gone_process_is_refused() {
    let mut child = sleeper();
    let identity = identity_of(child.id());
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(end_member(std::process::id(), identity, |_, _| false), Err(EndRefusal::Gone));
}
