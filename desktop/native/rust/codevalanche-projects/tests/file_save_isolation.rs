//! A file save must not wait for another project's slow Git remote, and must
//! still wait when the two projects share folders. Compares event order.
//! `SAVE_TIMINGS` prints how long the save waited, over five rounds.
use codevalanche_projects::{files, git, registry, ProjectsContext};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

#[path = "support/http_remote.rs"]
mod http_remote;

fn setup() -> (tempfile::TempDir, ProjectsContext) {
    let parent = std::env::var_os("FN1_TEST_ROOT").map(PathBuf::from).expect("FN1_TEST_ROOT must name owned test storage");
    let temp = tempfile::tempdir_in(parent).unwrap();
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: home,
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    (temp, ctx)
}

fn repo(root: &Path) {
    std::fs::create_dir_all(root).unwrap();
    for args in [
        &["init", "--initial-branch=main"][..],
        &["config", "user.name", "Fixture"],
        &["config", "user.email", "fixture@example.test"],
        &["commit", "--allow-empty", "-m", "fixture"],
    ] {
        git::run(root, args).unwrap();
    }
}

fn open(ctx: &ProjectsContext, name: &str, root: &Path) -> Value {
    std::fs::create_dir_all(root).unwrap();
    registry::handle(ctx, "POST", None, &Default::default(), &json!({"name": name, "rootDir": root})).unwrap()["workspace"].clone()
}

/// Saves in `b` while a fetch in `a` waits for its remote. Returns whether the
/// save finished before the remote answered, and how long it took.
fn save_during_fetch(ctx: &ProjectsContext, a: &Value, b: &Value, rounds: usize, patience: Duration) -> Vec<(bool, Duration)> {
    // One Git writer at a time in a process: two of these tests at once would
    // measure each other's fetch.
    static ONE_FETCH: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE_FETCH.lock().unwrap_or_else(|e| e.into_inner());
    http_remote::git_reaches_http_remotes();
    let root = ctx.root(a).unwrap();
    let remote = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    git::run(&root, &["remote", "add", "localprobe", &format!("http://{}/synthetic.git", remote.local_addr().unwrap())]).unwrap();
    // Detached on purpose: a fetch that never arrives must fail, not hang.
    let (accepted, connected) = mpsc::channel();
    std::thread::spawn(move || {
        for socket in remote.incoming() {
            if accepted.send(socket.unwrap()).is_err() {
                break;
            }
        }
    });
    (0..rounds).map(|round| {
        let (saved, reply) = mpsc::channel();
        std::thread::scope(|s| {
            let fetch = s.spawn(|| git::handle(ctx, a, "POST", "git", &Default::default(),
                &json!({"surface":"activity_git","action":"fetch","remote":"localprobe"})));
            let mut socket: std::net::TcpStream = connected.recv_timeout(Duration::from_secs(20)).expect("fetch did not reach the local remote");
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut line = String::new();
            BufReader::new(&socket).read_line(&mut line).unwrap();
            assert!(line.starts_with("GET /synthetic.git/info/refs"), "{line}");
            let remote_reply = s.spawn(move || {
                // The timeout only frees a save that waits for the fetch.
                let first = reply.recv_timeout(patience).is_ok();
                socket.write_all(b"HTTP/1.1 503 Busy\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").unwrap();
                first
            });
            let started = Instant::now();
            let text = format!("saved {round}\n");
            files::apply_mutation(ctx, b, "file_operation", "Saved a file.", vec![("note.txt".into(), Some(text.clone()), None)], Some(&format!("save_{round}"))).unwrap();
            let waited = started.elapsed();
            let _ = saved.send(());
            assert_eq!(std::fs::read_to_string(ctx.root(b).unwrap().join("note.txt")).unwrap(), text);
            let first = remote_reply.join().unwrap();
            let _ = fetch.join().unwrap();
            (first, waited)
        })
    }).collect()
}

#[test]
fn a_save_does_not_wait_for_an_unrelated_projects_fetch() {
    let (_t, ctx) = setup();
    repo(&ctx.home_dir.join("A"));
    repo(&ctx.home_dir.join("B"));
    let a = open(&ctx, "A", &ctx.home_dir.join("A"));
    let b = open(&ctx, "B", &ctx.home_dir.join("B"));
    let measure = std::env::var_os("SAVE_TIMINGS").is_some();
    let rounds = save_during_fetch(&ctx, &a, &b, if measure { 5 } else { 1 }, Duration::from_secs(if measure { 3 } else { 15 }));
    if measure {
        for (_, waited) in &rounds {
            eprintln!("save_wait_ms={}", waited.as_millis());
        }
    }
    assert!(rounds.iter().all(|(first, _)| *first), "a save in B waited for the fetch in A");
}

#[test]
fn a_save_in_a_linked_worktree_does_not_wait_for_the_main_projects_fetch() {
    let (_t, ctx) = setup();
    let (main, linked) = (ctx.home_dir.join("Main"), ctx.home_dir.join("Linked"));
    repo(&main);
    git::run(&main, &["worktree", "add", "-b", "topic", &linked.to_string_lossy()]).unwrap();
    let a = open(&ctx, "Main", &main);
    let b = open(&ctx, "Linked", &linked);
    assert!(save_during_fetch(&ctx, &a, &b, 1, Duration::from_secs(15))[0].0, "a save in a separate worktree waited for the fetch");
    // Its file is there and the main project's tree did not see it.
    assert!(linked.join("note.txt").exists() && !main.join("note.txt").exists());
}

#[test]
fn a_project_inside_another_projects_repository_still_takes_turns() {
    let (_t, ctx) = setup();
    let shared = ctx.home_dir.join("Shared");
    repo(&shared);
    let a = open(&ctx, "Repository", &shared);
    let b = open(&ctx, "Folder", &shared.join("folder"));
    // Longer than a save takes on a busy PC, or a slow save would pass for one that waited.
    assert!(!save_during_fetch(&ctx, &a, &b, 1, Duration::from_secs(10))[0].0, "a save ran inside a repository that another project was changing");
}
