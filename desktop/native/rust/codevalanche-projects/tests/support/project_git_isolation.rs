//! Git writers and unrelated project drafts must not block each other.
//! Compare event order, not a budget for local disk writes.
use super::*;
use codevalanche_projects::git;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

#[path = "http_remote.rs"]
mod http_remote;

fn init(root: &Path) {
    std::fs::create_dir(root).unwrap();
    git::run(root, &["init", "--initial-branch=main"]).unwrap();
    git::run(root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(root, &["config", "user.email", "fixture@example.test"]).unwrap();
    git::run(root, &["commit", "--allow-empty", "-m", "fixture"]).unwrap();
    git::run(root, &["branch", "topic"]).unwrap();
}

fn project_at(ctx: &ProjectsContext, name: &str, root: &Path) -> String {
    let made = call(
        ctx,
        &Host { deny: false },
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name": name, "rootDir": root}),
    );
    assert!(matches!(made.status, 200 | 201), "{}", made.body);
    let id = made.body["workspace"]["id"].as_str().unwrap();
    format!("/api/codevalanche/workspaces/{id}")
}

fn save(ctx: &ProjectsContext, route: &str, step: u8, revision: &mut Value) {
    let host = Host { deny: false };
    let text = format!("draft-{step}");
    let result = call(
        ctx,
        &host,
        "PATCH",
        route,
        &[],
        json!({
            "conversationId": "thread-b",
            "composerDraft": {"body":text,"updatedAt":format!("2026-10-28T10:34:5{step}.000Z")},
            "expectedDraftRevision":revision
        }),
    );
    assert_eq!(result.status, 200, "{}", result.body);
    assert_eq!(result.body["composerDrafts"]["thread-b"]["body"], text);
    *revision = result.body["draftRevision"].clone();
    assert!(revision.is_string());
    let read = call(
        ctx,
        &host,
        "GET",
        route,
        &[("conversationId", "thread-b")],
        Value::Null,
    );
    assert_eq!(read.status, 200);
    assert_eq!(read.body["composerDrafts"]["thread-b"]["body"], text);
    assert_eq!(read.body["draftRevision"], *revision);
}

#[test]
fn stage_ignores_another_draft_owner_but_rechecks_the_same_index_in_order() {
    let (_dir, ctx) = setup();
    let root = ctx.home_dir.join("IndexA");
    let other = ctx.home_dir.join("DraftB");
    init(&root);
    init(&other);
    let a = project_at(&ctx, "IndexA", &root);
    let b = project_at(&ctx, "DraftB", &other);
    let route = format!("{a}/git");
    let draft = format!("{b}/studio-ui-state");
    let mut revision = Value::Null;
    save(&ctx, &draft, 0, &mut revision);
    std::fs::write(root.join("note.txt"), "reviewed\n").unwrap();
    let host = Host { deny: false };
    let status = call(
        &ctx,
        &host,
        "GET",
        &route,
        &[("view", "changes")],
        Value::Null,
    );
    assert_eq!(status.status, 200, "{}", status.body);
    let body = json!({"action":"stage","paths":["note.txt"],"statusToken":status.body["changes"]["statusToken"]});
    let post = |host: &Host| call(&ctx, host, "POST", &route, &[], body.clone());
    assert_eq!(post(&Host { deny: true }).status, 403);
    let (done, completed) = mpsc::channel();
    let stage = || {
        let response = post(&host);
        let _ = done.send(());
        response
    };
    let independent = thread::scope(|s| {
        // Hold B's draft owner until a writer returns. The timeout only frees
        // the threads if a writer takes the global owner again.
        let guard =
            codevalanche_projects::files::project_mutation_lock(b.rsplit('/').next().unwrap());
        let first = s.spawn(stage);
        let second = s.spawn(stage);
        let finished = completed.recv_timeout(Duration::from_secs(15)).is_ok();
        drop(guard);
        let mut results = [first.join().unwrap(), second.join().unwrap()];
        results.sort_by_key(|r| r.status);
        assert_eq!(results[0].status, 200, "{}", results[0].body);
        assert_eq!(results[0].body["changes"]["staged"][0]["path"], "note.txt");
        assert_eq!(results[1].status, 409, "{}", results[1].body);
        assert_eq!(results[1].body["code"], "status_stale");
        finished
    });
    save(&ctx, &draft, 1, &mut revision);
    assert!(independent, "stage in A waited for the draft owner in B");
}

#[test]
fn slow_fetch_keeps_its_own_project_ordered_and_other_drafts_available() {
    http_remote::git_reaches_http_remotes();
    let (_dir, ctx) = setup();
    let root = ctx.home_dir.join("ProjectA");
    let b_root = ctx.home_dir.join("ProjectB");
    init(&root);
    git::run(&root, &["worktree", "add", "../ProjectB", "topic"]).unwrap();
    let a = project_at(&ctx, "ProjectA", &root);
    let b = project_at(&ctx, "ProjectB", &b_root);
    assert_ne!(a, b);
    let draft = format!("{b}/studio-ui-state");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let remote = format!("http://{}/synthetic.git", listener.local_addr().unwrap());
    git::run(&root, &["remote", "add", "localprobe", &remote]).unwrap();
    let mut revision = Value::Null;
    save(&ctx, &draft, 0, &mut revision);
    let host = Host { deny: false };
    let (finished, ended) = mpsc::channel();
    let (saved, read_back) = mpsc::channel();
    let (ready, reading) = mpsc::sync_channel(0);
    thread::scope(|s| {
        let fetch = s.spawn(|| {
            let result = call(
                &ctx,
                &host,
                "POST",
                &format!("{a}/git"),
                &[],
                json!({"surface":"activity_git","action":"fetch","remote":"localprobe"}),
            );
            let _ = finished.send(());
            result
        });
        listener.set_nonblocking(true).unwrap();
        let start = Instant::now();
        let mut socket = loop {
            match listener.accept() {
                Ok((socket, _)) => break socket,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        start.elapsed() < Duration::from_secs(20)
                            && ended.recv_timeout(Duration::from_millis(10))
                                == Err(mpsc::RecvTimeoutError::Timeout),
                        "fetch did not reach the local remote"
                    );
                }
                Err(e) => panic!("local remote failed: {e}"),
            }
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = String::new();
        BufReader::new(&socket).read_line(&mut request).unwrap();
        assert!(request.starts_with("GET /synthetic.git/info/refs"));
        let reply = s.spawn(move || {
            // A timeout only releases a regressed writer so all threads can join.
            let available = read_back.recv_timeout(Duration::from_secs(5)).is_ok();
            let sent = Instant::now();
            socket
                .write_all(b"HTTP/1.1 503 Busy\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                .unwrap();
            (sent, available)
        });
        let same = s.spawn(|| {
            ready.send(()).unwrap();
            let state = call(
                &ctx,
                &host,
                "GET",
                &format!("{a}/studio-ui-state"),
                &[],
                Value::Null,
            );
            assert_eq!(state.status, 200);
            assert!(state.body["composerDrafts"]["thread-b"].is_null());
            Instant::now()
        });
        reading.recv_timeout(Duration::from_secs(5)).unwrap();
        let writer = s.spawn(|| {
            let result = call(
                &ctx,
                &host,
                "POST",
                &format!("{b}/git"),
                &[],
                json!({
                    "surface":"activity_git","action":"create_branch","name":"from-topic",
                    "applyPrefix":false, "checkout":false
                }),
            );
            assert_eq!(result.status, 200, "{}", result.body);
            assert_eq!(result.body["result"]["createdBranch"], "from-topic");
            Instant::now()
        });
        let old = revision.clone();
        save(&ctx, &draft, 1, &mut revision);
        let stale = json!({
            "conversationId":"thread-b","expectedDraftRevision":old,"composerDraft":null
        });
        assert_eq!(
            call(
                &ctx,
                &Host { deny: true },
                "PATCH",
                &draft,
                &[],
                stale.clone()
            )
            .status,
            403
        );
        let mut stranger = ctx.clone();
        stranger.tenant_id = "another-tenant".into();
        let denied = call(&stranger, &host, "PATCH", &draft, &[], stale.clone());
        assert_eq!(denied.status, 404, "{}", denied.body);
        ROOT_DENIAL.with(|v| *v.borrow_mut() = Some(b_root.clone()));
        let forbidden = call(&ctx, &host, "PATCH", &draft, &[], stale.clone());
        ROOT_DENIAL.with(|v| *v.borrow_mut() = None);
        assert_eq!(forbidden.status, 403);
        let conflict = call(&ctx, &host, "PATCH", &draft, &[], stale);
        assert_eq!(conflict.status, 409);
        assert_eq!(conflict.body["code"], "studio_composer_draft_conflict");
        assert_eq!(conflict.body["draftRevision"], revision);
        let _ = saved.send(());
        let (sent, available) = reply.join().unwrap();
        assert!(writer.join().unwrap() >= sent);
        let result = fetch.join().unwrap();
        assert_eq!(result.status, 409, "{}", result.body);
        assert_eq!(result.body["result"]["code"], "git_command_failed");
        assert!(
            same.join().unwrap() >= sent,
            "the same project bypassed the fetch"
        );
        save(&ctx, &draft, 2, &mut revision);
        assert!(available, "unrelated draft waited for the Git remote");
    });
    assert_eq!(
        git::run(&root, &["branch", "--show-current"])
            .unwrap()
            .trim(),
        "main"
    );
    assert_eq!(
        git::run(&b_root, &["branch", "--show-current"])
            .unwrap()
            .trim(),
        "topic"
    );
    assert_eq!(
        git::run(&root, &["rev-parse", "from-topic"]).unwrap(),
        git::run(&b_root, &["rev-parse", "topic"]).unwrap()
    );
}

#[test]
fn moved_project_does_not_apply_an_earlier_git_request_to_its_replacement() {
    let (_dir, ctx) = setup();
    let root = ctx.home_dir.join("before");
    init(&root);
    let project = project_at(&ctx, "Move", &root);
    let id = project.rsplit('/').next().unwrap();
    let before = ctx.manifest(id).unwrap();
    let moved = ctx.home_dir.join("after");
    std::fs::rename(&root, &moved).unwrap();
    assert_eq!(project_at(&ctx, "Move", &moved), project);
    init(&root);
    let switch = json!({"surface":"activity_git","action":"checkout_branch","name":"topic"});
    let stale = git::handle(&ctx, &before, "POST", "git", &Default::default(), &switch);
    let current = call(
        &ctx,
        &Host { deny: false },
        "POST",
        &format!("{project}/git"),
        &[],
        switch,
    );
    assert_eq!(current.status, 200, "{}", current.body);
    assert_eq!(
        git::run(&moved, &["branch", "--show-current"])
            .unwrap()
            .trim(),
        "topic"
    );
    assert_eq!(
        git::run(&root, &["branch", "--show-current"])
            .unwrap()
            .trim(),
        "main"
    );
    assert_eq!(stale.unwrap_err().code, "folder_replaced");

    // Even a matching index token cannot authorize the replacement folder.
    std::fs::write(root.join("note.txt"), "another project\n").unwrap();
    let token = git::status(&root).unwrap()["statusToken"].clone();
    let stage = json!({"action":"stage","paths":["note.txt"],"statusToken":token});
    let refused = git::handle(&ctx, &before, "POST", "git", &Default::default(), &stage);
    assert_eq!(refused.unwrap_err().code, "folder_replaced");
    assert!(git::run(&root, &["ls-files", "--", "note.txt"])
        .unwrap()
        .is_empty());
}

/// N13: every project waited for as long as Git made one agent's copy. Its post-checkout hook holds
/// that copy in the middle here.
#[test]
fn a_copy_being_made_holds_its_own_repository_and_project_and_no_other() {
    let (_dir, mut ctx) = setup();
    for dir in [&mut ctx.profile_dir, &mut ctx.home_dir, &mut ctx.storage_root] {
        std::fs::create_dir_all(&*dir).unwrap();
        *dir = PathBuf::from(dir.canonicalize().unwrap().to_string_lossy().trim_start_matches(r"\\?\"));
    }
    let root = ctx.home_dir.join("CopyA");
    let other = ctx.home_dir.join("CopyB");
    init(&root);
    init(&other);
    let a = project_at(&ctx, "CopyA", &root);
    let b = project_at(&ctx, "CopyB", &other);
    let manifest = ctx.manifest(a.rsplit('/').next().unwrap()).unwrap();
    let (begun, go) = (ctx.home_dir.join("begun"), ctx.home_dir.join("go"));
    let slashes = |p: &Path| p.to_string_lossy().trim_start_matches(r"\\?\").replace('\\', "/");
    let hook = root.join(".git/hooks/post-checkout");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, format!("#!/bin/sh\necho x >> '{}'\nwhile [ ! -f '{}' ]; do sleep 0.05; done\n", slashes(&begun), slashes(&go))).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let copy = |conversation: &str| {
        let made = git::handle_owned_worktree_in(&ctx, &manifest, &root, conversation, &json!({
            "action":"worktree-create","branch":format!("projects/{conversation}"),"createBranch":true,"startPoint":"HEAD"
        })).unwrap();
        let made = if made["result"].is_object() { made["result"].clone() } else { made };
        assert_eq!(made["ok"], true, "{made}");
        PathBuf::from(made["worktreePath"].as_str().unwrap())
    };
    let write = |route: &str, query: &[(&str, &str)]| {
        let host = Host { deny: false };
        let saved = call(&ctx, &host, "PUT", &format!("{route}/files"), query, json!({"path":"note.txt","content":"mine\n","expectedPreviousContentSha256":"absent"}));
        assert_eq!(saved.status, 200, "{}", saved.body);
        let read = call(&ctx, &host, "GET", &format!("{route}/files"), &[query, &[("path", "note.txt")]].concat(), Value::Null);
        assert_eq!(read.status, 200, "{}", read.body);
    };
    let copies_begun = || std::fs::read_to_string(&begun).map_or(0, |s| s.lines().count());
    let (ctx, copy, a, b) = (&ctx, &copy, a.as_str(), b.as_str());
    let post = |method: &str, route: String, query: &[(&str, &str)], body: Value| {
        let answer = call(ctx, &Host { deny: false }, method, &route, query, body);
        assert_eq!(answer.status, 200, "{route}: {}", answer.body);
    };
    let post = &post;
    // Makes a copy, holds it in its hook, and gives what went on and what ended before it.
    let hold = |conversation: &'static str, free: Vec<(&'static str, Box<dyn FnOnce() + Send + '_>)>, held: Vec<(&'static str, Box<dyn FnOnce() + Send + '_>)>| {
        let _ = std::fs::remove_file(&go);
        let before = copies_begun();
        thread::scope(|s| {
            let copying = s.spawn(|| copy(conversation));
            let start = Instant::now();
            while copies_begun() == before {
                assert!(start.elapsed() < Duration::from_secs(20), "the copy never reached its hook");
                thread::park_timeout(Duration::from_millis(20));
            }
            let (ended, seen) = mpsc::channel();
            let run = |(name, work)| {
                let (ended, work): (_, Box<dyn FnOnce() + Send>) = (ended.clone(), work);
                s.spawn(move || { work(); let _ = ended.send(name); })
            };
            let mut all: Vec<_> = held.into_iter().map(run).collect();
            // Time to reach what holds them, and to be seen when nothing does.
            let mut before_copy: Vec<_> = seen.recv_timeout(Duration::from_millis(500)).into_iter().collect();
            let expected = free.len();
            all.extend(free.into_iter().map(run));
            while before_copy.len() < expected {
                let Ok(name) = seen.recv_timeout(Duration::from_secs(10)) else { break };
                before_copy.push(name);
            }
            while let Ok(name) = seen.recv_timeout(Duration::from_secs(1)) { before_copy.push(name); }
            std::fs::write(&go, "").unwrap();
            let made = copying.join().unwrap();
            for work in all { work.join().unwrap(); }
            assert!(git::registered_worktree(&root, &made));
            before_copy.sort_unstable();
            before_copy
        })
    };
    let ended = hold("first", vec![
        ("files of another project", Box::new(|| write(b, &[]))),
        ("files of the project", Box::new(|| write(a, &[]))),
    ], vec![
        ("a second copy", Box::new(|| { copy("second"); })),
        ("a Git change", Box::new(|| post("POST", format!("{a}/git"), &[],
            json!({"surface":"activity_git","action":"create_branch","name":"mine","applyPrefix":false,"checkout":false})))),
    ]);
    assert_eq!(ended, ["files of another project", "files of the project"]);
    let own = |conversation: &str| git::owned_worktree_path(ctx, &manifest, conversation);
    assert!(git::registered_worktree(&root, &own("second")) && own("second") != own("first"));
    assert!(git::run(&root, &["rev-parse", "--verify", "refs/heads/mine"]).is_ok());
    let id = a.rsplit('/').next();
    let ended = hold("third", vec![
        ("the registry", Box::new(|| { project_at(ctx, "CopyB", &other); })),
    ], vec![
        ("the deletion of the project", Box::new(|| {
            codevalanche_projects::registry::handle(ctx, "DELETE", id, &Default::default(), &Value::Null).unwrap();
        })),
    ]);
    assert_eq!(ended, ["the registry"]);
    assert!(ctx.manifest(id.unwrap()).is_err(), "deleted once the copy was done");
}
