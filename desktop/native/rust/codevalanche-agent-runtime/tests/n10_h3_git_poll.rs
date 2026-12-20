//! n10 H3.2 (MANDAT-FINAL, H3): the poll's git reads run off the poll
//! thread, one project at a time, each command stopped after 10 s; a slow
//! project never holds the others, and a result that arrives after a newer
//! read started is ignored.
//!
//! Its own test binary: test 04 puts a fake `git` first on PATH before the
//! first git call of the process (the executable is chosen once per process).
use codevalanche_agent_runtime::runtime::git_poll::{GitPoll, POLL_GIT_TIMEOUT};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// H3.2: git fake de 30 s pe proiectul A; sondaj pe B; B răspunde sub 1 s.
#[test]
fn n10_h3_03_slow_git_does_not_block_other_projects() {
    let a = PathBuf::from("/fixture/project-a");
    let b = PathBuf::from("/fixture/project-b");
    let poll = GitPoll::new(|root: &Path| {
        if root.ends_with("project-a") {
            std::thread::sleep(Duration::from_secs(30));
        }
        format!("status of {}", root.display())
    });
    let began = Instant::now();
    let read = poll.read_all(&[a.clone(), b.clone()], Duration::from_millis(500));
    let took = began.elapsed();
    assert!(took < Duration::from_secs(1), "the poll took {took:?}");
    let of = |root: &Path| read.iter().find(|(r, _)| r == root).map(|(_, reading)| reading.clone());
    assert_eq!(of(&b).flatten().map(|r| r.value), Some("status of /fixture/project-b".to_owned()));
    assert!(of(&a).flatten().is_none(), "A is still reading");
    // The next poll, with A's read still running: B again under 1 s, and A
    // is not read a second time meanwhile (no pile of slow gits).
    let began = Instant::now();
    let read = poll.read_all(&[a.clone(), b.clone()], Duration::from_millis(500));
    assert!(began.elapsed() < Duration::from_secs(1), "{:?}", began.elapsed());
    assert!(read.iter().any(|(r, reading)| r == &b && reading.is_some()));
    assert!(poll.reads_started(&a) <= 2, "{}", poll.reads_started(&a));
}

/// H3.2: un rezultat vechi, sosit după ce a pornit o citire mai nouă, e ignorat.
#[test]
fn n10_h3_05_stale_git_result_ignored() {
    stale_result_scenario(None);
}

/// RV n10_h3_05 (sweep 1745): each read runs on its own thread, so the order
/// in which two reads take their gate is the scheduler's. A read that is
/// slow to start (here made slow on purpose) must not swap the gates: the
/// test must still end, with the same verdict, whatever the scheduler does.
#[test]
fn n10_h3_05_stale_git_result_ignored_whatever_order_the_reads_start_in() {
    for slow in 1..=4 {
        stale_result_scenario(Some(slow));
    }
}

fn stale_result_scenario(slow_call: Option<u32>) {
    let root = PathBuf::from("/fixture/project");
    // Each read waits for its own gate; the gates are opened in reverse.
    let gates: Arc<Mutex<Vec<mpsc::Receiver<()>>>> = Arc::default();
    let (open_first, first) = mpsc::channel();
    let (open_second, second) = mpsc::channel();
    gates.lock().unwrap().extend([first, second]);
    let calls = Arc::new(Mutex::new(0u32));
    let taken = Arc::new(Mutex::new(0u32));
    let (finished, done) = mpsc::channel::<u32>();
    let poll = {
        let (gates, calls, taken, finished) = (gates.clone(), calls.clone(), taken.clone(), Mutex::new(finished));
        GitPoll::new(move |_: &Path| {
            let n = {
                let mut calls = calls.lock().unwrap();
                *calls += 1;
                *calls
            };
            if slow_call == Some(n) {
                std::thread::sleep(Duration::from_millis(300));
            }
            let gate = gates.lock().unwrap().remove(0);
            *taken.lock().unwrap() += 1;
            gate.recv().unwrap();
            let _ = finished.lock().unwrap().send(n);
            if n == 1 { "old".to_owned() } else { "new".to_owned() }
        })
    };
    // A request is followed by the next one only once its read holds its
    // gate, so gate k always belongs to generation k.
    let gate_taken = |count: u32| {
        let began = Instant::now();
        while *taken.lock().unwrap() < count {
            assert!(began.elapsed() < Duration::from_secs(5), "citirea {count} nu a pornit în 5 s");
            std::thread::sleep(Duration::from_millis(2));
        }
    };
    let first_generation = poll.request(&root);
    gate_taken(1);
    let second_generation = poll.request(&root);
    gate_taken(2);
    assert!(second_generation > first_generation);
    // The old read ends first, after the newer one started: ignored.
    open_first.send(()).unwrap();
    assert_eq!(done.recv_timeout(Duration::from_secs(5)).unwrap(), 1, "prima citire se termină prima ({slow_call:?})");
    std::thread::sleep(Duration::from_millis(50));
    assert!(poll.latest(&root).is_none(), "an old result arrived after a newer read started");
    open_second.send(()).unwrap();
    assert_eq!(done.recv_timeout(Duration::from_secs(5)).unwrap(), 2);
    let latest = wait_latest(&poll, &root);
    assert_eq!((latest.generation, latest.value.as_str()), (second_generation, "new"));
    // And a new result is never replaced by an older one.
    let (open_third, third) = mpsc::channel();
    let (open_fourth, fourth) = mpsc::channel();
    gates.lock().unwrap().extend([third, fourth]);
    let third_generation = poll.request(&root);
    gate_taken(3);
    let fourth_generation = poll.request(&root);
    gate_taken(4);
    open_fourth.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(5)).unwrap();
    let began = Instant::now();
    while poll.latest(&root).map(|r| r.generation) != Some(fourth_generation) {
        assert!(began.elapsed() < Duration::from_secs(5),
            "rezultatul citirii noi nu a sosit în 5 s; testul nu are voie să aștepte la nesfârșit ({slow_call:?})");
        std::thread::sleep(Duration::from_millis(5));
    }
    open_third.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(5)).unwrap();
    std::thread::sleep(Duration::from_millis(50));
    assert!(third_generation < fourth_generation);
    assert_eq!(poll.latest(&root).unwrap().generation, fourth_generation);
}

fn wait_latest(poll: &GitPoll<String>, root: &Path) -> codevalanche_agent_runtime::runtime::git_poll::Reading<String> {
    let began = Instant::now();
    loop {
        if let Some(latest) = poll.latest(root) {
            return latest;
        }
        assert!(began.elapsed() < Duration::from_secs(5), "no result");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// H3.2: git fals care nu se termină; sondaj; oprit la 10 s, fără proces rămas.
/// Every command of the fake hangs (only `--version` answers), the
/// configuration read before the command included.
#[cfg(unix)]
#[test]
fn n10_h3_04_git_poll_timeout_10s() {
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(POLL_GIT_TIMEOUT, Duration::from_secs(10));
    let bin = tempfile::tempdir().unwrap();
    let pids = bin.path().join("pids");
    let fake = bin.path().join("git");
    std::fs::write(
        &fake,
        format!(
            "#!/bin/sh\ncase \"$1\" in --version) echo 'git version 2.45.0'; exit 0;; esac\necho $$ >> '{}'\nexec sleep 1000\n",
            pids.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![bin.path().to_path_buf()];
    paths.extend(std::env::split_paths(&path));
    std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
    let project = tempfile::tempdir().unwrap();

    let (sent, answer) = mpsc::channel();
    let root = project.path().to_path_buf();
    let began = Instant::now();
    std::thread::spawn(move || {
        let read = codevalanche_agent_runtime::runtime::git_poll::status(&root);
        let _ = sent.send(read);
    });
    let read = answer.recv_timeout(Duration::from_secs(15)).expect("the poll's git read never stopped");
    let took = began.elapsed();
    assert!(read.is_err(), "{read:?}");
    assert!(took >= Duration::from_secs(9) && took < Duration::from_secs(13), "stopped after {took:?}");
    std::thread::sleep(Duration::from_millis(200));
    let started = std::fs::read_to_string(&pids).unwrap_or_default();
    assert!(!started.trim().is_empty(), "the fake git ran");
    for pid in started.split_whitespace() {
        assert!(!Path::new(&format!("/proc/{pid}")).exists() || zombie_free(pid), "git {pid} is still running");
    }
}

#[cfg(unix)]
fn zombie_free(pid: &str) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or(true, |stat| stat.split_whitespace().nth(2) == Some("Z"))
}
