// Included by undo_record_tests.rs, inside its `spliced_history` module.

/// Runs `work` once per round while project `a` fetches from a local remote
/// that answers late (a real one may take up to 120 s). Returns whether the
/// work finished before the remote answered, and how long it took. Compares
/// event order, not a disk time budget; `UNDO_TIMINGS` runs five rounds.
fn during_a_fetch(c: &ProjectsContext, a: &Value, patience: std::time::Duration, mut work: impl FnMut(usize)) -> bool {
    use std::io::{BufRead, BufReader, Write};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    // One Git writer at a time in a process: two of these tests at once would
    // measure each other's fetch.
    static ONE_FETCH: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE_FETCH.lock().unwrap_or_else(|e| e.into_inner());
    let root = c.root(a).unwrap();
    let git = |args: &[&str]| codevalanche_projects::git::run(&root, args).unwrap();
    if !root.join(".git").exists() {
        git(&["init", "--initial-branch=main"]);
    }
    let remote = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    git(&["remote", "add", "localprobe", &format!("http://{}/synthetic.git", remote.local_addr().unwrap())]);

    // Detached on purpose: a fetch that never arrives must fail, not hang.
    let (accepted, connected) = mpsc::channel();
    std::thread::spawn(move || {
        for socket in remote.incoming() {
            if accepted.send(socket.unwrap()).is_err() {
                break;
            }
        }
    });

    let measure = std::env::var_os("UNDO_TIMINGS").is_some();
    let mut independent = true;
    for round in 0..if measure { 5 } else { 1 } {
        let (finished, reply) = mpsc::channel();
        std::thread::scope(|s| {
            let fetch = s.spawn(|| {
                codevalanche_projects::git::handle(c, a, "POST", "git", &Default::default(),
                    &json!({"surface":"activity_git","action":"fetch","remote":"localprobe"}))
            });
            let mut socket: std::net::TcpStream = connected.recv_timeout(Duration::from_secs(20)).expect("fetch did not reach the local remote");
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut line = String::new();
            BufReader::new(&socket).read_line(&mut line).unwrap();
            assert!(line.starts_with("GET /synthetic.git/info/refs"), "{line}");
            let remote_reply = s.spawn(move || {
                // The timeout only frees work that waits for the fetch.
                let first = reply.recv_timeout(if measure { Duration::from_secs(3) } else { patience }).is_ok();
                socket.write_all(b"HTTP/1.1 503 Busy\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").unwrap();
                first
            });
            let started = Instant::now();
            work(round);
            let waited = started.elapsed();
            let _ = finished.send(());
            independent &= remote_reply.join().unwrap();
            // The remote refused, so the fetch itself reports a failure.
            let _ = fetch.join().unwrap();
            if measure {
                eprintln!("other_project_wait_ms={}", waited.as_millis());
            }
        });
    }
    independent
}

const PATIENT: std::time::Duration = std::time::Duration::from_secs(15);

fn second_project(c: &ProjectsContext) -> Value {
    registry::handle(c, "POST", None, &Default::default(), &json!({"name":"Fetching fixture"})).unwrap()["workspace"].clone()
}

fn finished_turn(c: &ProjectsContext, m: &Value, run: &str, after: &str) {
    use sha2::{Digest, Sha256};
    let state = json!({"toolCalls":[{"toolCallId":format!("external_{run}"),"capabilityId":"external_agent.run",
        "status":"resolved","output":{"undoPreimage":{"unrecoverablePaths":[],"files":[
            {"path":"a.txt","previousContent":"before","contentSha256":format!("{:x}", Sha256::digest(after))}]}}}]});
    record_native_turn(c, m["id"].as_str().unwrap(), &state, &c.now).unwrap();
}

/// The end of a turn records its Undo group before its transcript row.
#[test]
fn a_slow_fetch_in_one_project_does_not_hold_back_the_end_of_a_turn_in_another() {
    let (_t, c, b) = workspace();
    let a = second_project(&c);
    let independent = during_a_fetch(&c, &a, PATIENT, |round| {
        finished_turn(&c, &b, &round.to_string(), "after");
        assert_eq!(history(&c, &b).unwrap()["entries"].as_array().unwrap().len(), round + 1);
    });
    assert!(independent, "the turn in one project waited for the other project's fetch");
}

#[test]
fn a_slow_fetch_in_one_project_does_not_hold_back_an_undo_in_another() {
    use crate::workspace::undo;
    let (_t, c, b) = workspace();
    let a = second_project(&c);
    let file = c.root(&b).unwrap().join("a.txt");
    let independent = during_a_fetch(&c, &a, PATIENT, |round| {
        let run = round.to_string();
        std::fs::write(&file, "after").unwrap();
        finished_turn(&c, &b, &run, "after");
        let plan = undo::plan(&c, &b, Some(&run)).unwrap();
        let done = undo::handle(&c, &b, &json!({"reviewedSelection":{"workspaceId":b["id"],"runId":run,
            "operationRunId":plan["operationRunId"],"operationRevision":plan["operationRevision"],
            "affectedPaths":plan["affectedPaths"]}})).unwrap();
        assert_eq!(done.status, 200, "{:?}", done.body);
        assert_eq!(std::fs::read(&file).unwrap(), b"before");
    });
    assert!(independent, "the Undo in one project waited for the other project's fetch");
}

/// What stays in order: another writer of the same project, and a holder of
/// every project at once (a worktree, a discard, a file save).
#[test]
fn an_undo_record_still_waits_for_its_own_project_and_for_the_whole_owner() {
    use std::sync::mpsc;
    use std::time::Duration;
    let (_t, c, m) = workspace();
    let id = m["id"].as_str().unwrap();
    for (run, hold) in [("own", Some(id)), ("whole", None)] {
        let guard = match hold {
            Some(id) => files::project_mutation_lock(id),
            None => files::mutation_lock(),
        };
        let (done, finished) = mpsc::channel();
        std::thread::scope(|s| {
            s.spawn(|| {
                append(&c, &m, group(&m, run, &["a.txt"])).unwrap();
                done.send(()).unwrap();
            });
            let early = finished.recv_timeout(Duration::from_millis(300)).is_ok();
            drop(guard);
            assert!(!early, "the {run} owner was bypassed");
            finished.recv_timeout(Duration::from_secs(10)).unwrap();
        });
    }
    assert_eq!(history(&c, &m).unwrap()["entries"].as_array().unwrap().len(), 2);
}

/// Concurrent turn ends of one project keep every group, in both projects.
#[test]
fn concurrent_turn_ends_keep_every_group_in_each_project() {
    let (_t, c, a) = workspace();
    let b = second_project(&c);
    std::thread::scope(|s| {
        for m in [&a, &b] {
            for turn in 0..8 {
                let c = &c;
                s.spawn(move || append(c, m, group(m, &format!("run_{turn}"), &["a.txt", "b.txt"])).unwrap());
            }
        }
    });
    for m in [&a, &b] {
        assert_eq!(history(&c, m).unwrap()["entries"].as_array().unwrap().len(), 16);
        assert_eq!(std::fs::read(path(&c, m)).unwrap(), rewritten(&c, m));
    }
}
