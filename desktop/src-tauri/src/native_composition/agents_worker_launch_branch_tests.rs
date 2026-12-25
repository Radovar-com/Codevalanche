//! V19: a new worker process starts only in the copy and on the branch chosen for
//! its turn. The copy changes between the model's admission and the start; the
//! start is refused with nothing written, the message stays, the reason can be
//! read, and the next turn starts once. A neighbor's process is left alone.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Two workers, each in its own Git worktree, over the real desktop host.
struct Stand {
    f: Fixture,
    repo: PathBuf,
    checkout: PathBuf,
    neighbor: PathBuf,
    scope: RunScope,
    neighbor_scope: RunScope,
    calls: Arc<Mutex<Vec<PathBuf>>>,
    rt: Arc<NativeRuntime>,
    _update: Arc<crate::commands::authorities::update::UpdateAuthorityImpl>,
}

/// `change` runs just before the start of the process whose turn is `at`
/// (the neighbor's own turn is number 0).
fn stand(at: usize, change: impl Fn(&Path, &Path, &Path) + Send + Sync + 'static) -> Stand {
    let mut f = Fixture::new();
    f.ctx.projects.authorization = Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization));
    let root = dunce::canonicalize(f.ctx.projects.root(&f.manifest).unwrap()).unwrap();
    let (checkout, neighbor) = (root.join(".creator-worktrees/worker-owned"), root.join(".creator-worktrees/worker-neighbor"));
    let repo = dunce::canonicalize(f._temp.path()).unwrap().join("synthetic-repo");
    std::fs::create_dir_all(repo.join("app")).unwrap();
    std::fs::write(repo.join("app/cwd-marker.txt"), "repository baseline").unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["add", "app/cwd-marker.txt"]);
    git(&repo, &["-c", "user.name=CWD fixture", "-c", "user.email=fixture@invalid.example", "commit", "-qm", "fixture"]);
    make_worktree(&repo, &checkout, "worker-owned", OWNED_MARKER);
    make_worktree(&repo, &neighbor, "worker-neighbor", NEIGHBOR_MARKER);
    let (db, _) = codevalanche_store::Store::open(f.ctx.projects.profile_dir.join("missions.db"), Default::default()).unwrap();
    let missions = MissionsStore::new(Arc::new(db));
    missions.ensure_project(NewProject {
        workspace_id: f.workspace.clone(), tenant_id: f.ctx.projects.tenant_id.clone(), owner_id: f.ctx.projects.owner_id.clone(),
        coordinator_conversation_id: crate::native_composition::missions::coordinator_conversation(&f.workspace),
        model_id: None, settings: Default::default(), migrated_from: None,
    }).unwrap();
    let worker = |id: &str, folder: &Path| {
        let conversation = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
        missions.insert_agents(vec![NewAgent {
            agent_id: id.into(), workspace_id: f.workspace.clone(), conversation_id: conversation.clone(), title: id.into(),
            instructions: "Keep existing files".into(), state: AgentState::Idle, worktree_path: Some(folder.display().to_string()),
        }]).unwrap();
        Fn4RunConversations.resolve(&f.ctx, &f.workspace, Some(&conversation), None).unwrap()
    };
    let (scope, neighbor_scope) = (worker("agent-owned", &checkout), worker("agent-neighbor", &neighbor));
    assert!(crate::native_composition::missions::install(Missions::new(missions, Arc::new(IdlePorts { repo: repo.clone(), checkout: checkout.clone() }))));
    let store = open_project_journal(&f.ctx);
    let update = install_cwd_host(&f.ctx, &store);
    let calls = Arc::new(Mutex::new(Vec::new()));
    let started = AtomicUsize::new(0);
    let paths = (repo.clone(), checkout.clone(), neighbor.clone());
    let provider = cwd_provider(calls.clone(), None, Some(Box::new(move || {
        if started.fetch_add(1, Ordering::AcqRel) == at {
            change(&paths.0, &paths.1, &paths.2);
        }
    })));
    let rt = cwd_runtime(&scope.workspace_root, &store, &provider);
    Stand { f, repo, checkout, neighbor, scope, neighbor_scope, calls, rt, _update: update }
}

impl Stand {
    fn turn(&mut self, request: &str, scope: &RunScope) -> String {
        self.f.ctx.request_id = request.into();
        run_turn(&self.rt, &self.f.ctx, scope, &scope.workspace_root)
    }
    fn events(&self, run: &str) -> Vec<Value> {
        self.rt.store.read_run(run).unwrap()
    }
    /// The turn ended before any process, with its message kept and a reason
    /// that names what happened.
    fn assert_refused(&self, run: &str) {
        let events = self.events(run);
        let of = |kind: &str| events.iter().filter(|e| e["kind"] == kind).collect::<Vec<_>>();
        assert!(of("tool.resolved").is_empty(), "the process started: {events:?}");
        assert_eq!(of("tool.requested")[0]["payload"]["input"]["prompt"], "Report implicit cwd", "the message is kept");
        assert_eq!(of("tool.failed")[0]["payload"]["error"]["code"], "claude_spawn_failed");
        assert_eq!(of("run.failed")[0]["payload"]["reason"], "claude_spawn_failed", "failed once, not interrupted");
        let status = self.rt.execution_status(&self.f.ctx, run).unwrap();
        assert!(!status.running && !status.retained, "nothing is left to stop");
    }
    /// Closes the process a turn kept. On a busy machine the stop can answer
    /// before the exit is confirmed; it still has to be confirmed in the end.
    fn close(&self, run: &str) {
        let until = Instant::now() + Duration::from_secs(20);
        while let Err(error) = self.rt.revoke(run) {
            assert!(error.code == "backend_process_stop_unconfirmed" && Instant::now() < until, "{error:?}");
            std::thread::park_timeout(Duration::from_millis(100));
        }
    }
    /// The turn started one process, in the worker's own folder.
    fn assert_answered(&self, run: &str) {
        assert_cwd_answer(&self.events(run), &self.checkout.join("app"));
        assert_eq!(turn_start_trace::timing(run).unwrap()["outcome"], "started");
    }
    fn neighbor_starts(&mut self) -> String {
        let scope = self.neighbor_scope.clone();
        let run = self.turn("req_v19_neighbor", &scope);
        assert_cwd_marker(&self.events(&run), &self.neighbor.join("app"), NEIGHBOR_MARKER);
        run
    }
    /// The neighbor's process from before still answers, without a new start.
    fn assert_neighbor_untouched(&mut self, before: &str) {
        assert!(self.rt.execution_status(&self.f.ctx, before).unwrap().retained, "the neighbor's process was closed");
        let scope = self.neighbor_scope.clone();
        let next = self.turn("req_v19_neighbor_again", &scope);
        assert_cwd_marker(&self.events(&next), &self.neighbor.join("app"), NEIGHBOR_MARKER);
        assert_eq!(turn_start_trace::timing(&next).unwrap()["outcome"], "kept_cli");
        self.close(&next);
    }
}

/// Runs `body` in a child process: the desktop's owners bind once per process.
fn alone(name: &str, body: impl FnOnce()) {
    const CHILD: &str = "CODEVALANCHE_SYNTHETIC_WORKER_BRANCH_CHILD";
    if std::env::var_os(CHILD).is_some() {
        return body();
    }
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--exact").arg(format!("{}::{name}", module_path!().split_once("::").unwrap().1)).arg("--nocapture")
        .env(CHILD, "1").output().unwrap();
    print!("{}", String::from_utf8_lossy(&result.stdout));
    eprint!("{}", String::from_utf8_lossy(&result.stderr));
    assert!(String::from_utf8_lossy(&result.stdout).contains("running 1 test"), "the child runs this exact test");
    assert!(result.status.success(), "{name} failed in its own process");
}

#[test]
fn a_branch_switched_before_the_start_is_refused_and_the_next_turn_starts_once() {
    alone("a_branch_switched_before_the_start_is_refused_and_the_next_turn_starts_once", || {
        let mut s = stand(1, |_, checkout, _| git(checkout, &["switch", "-qc", "worker-changed"]));
        let scope = s.scope.clone();
        let beside = s.neighbor_starts();
        let refused = s.turn("req_v19_switched", &scope);
        s.assert_refused(&refused);
        // The next send chooses the branch the copy is on now.
        let next = s.turn("req_v19_again", &scope);
        s.assert_answered(&next);
        assert_eq!(s.calls.lock().unwrap().len(), 3, "the refused turn was not repeated on its own");
        s.close(&next);
        s.assert_neighbor_untouched(&beside);
    });
}

#[test]
fn a_copy_replaced_before_the_start_is_refused_and_starts_once_when_it_is_back() {
    alone("a_copy_replaced_before_the_start_is_refused_and_starts_once_when_it_is_back", || {
        // Another copy of the same repository, at the same path and on a branch
        // of the same name: only what the folder is tells them apart.
        let mut s = stand(1, |repo, checkout, _| {
            let displaced = checkout.with_file_name("worker-displaced");
            git(repo, &["worktree", "move", checkout.to_str().unwrap(), displaced.to_str().unwrap()]);
            git(&displaced, &["switch", "-qc", "worker-displaced"]);
            git(repo, &["worktree", "add", "-q", checkout.to_str().unwrap(), "worker-owned"]);
        });
        let scope = s.scope.clone();
        let beside = s.neighbor_starts();
        let refused = s.turn("req_v19_replaced", &scope);
        s.assert_refused(&refused);
        let (checkout, displaced) = (s.checkout.clone(), s.checkout.with_file_name("worker-displaced"));
        git(&s.repo, &["worktree", "remove", checkout.to_str().unwrap()]);
        git(&displaced, &["switch", "-q", "worker-owned"]);
        git(&s.repo, &["worktree", "move", displaced.to_str().unwrap(), checkout.to_str().unwrap()]);
        let next = s.turn("req_v19_restored", &scope);
        s.assert_answered(&next);
        s.close(&next);
        s.assert_neighbor_untouched(&beside);
    });
}

#[test]
fn an_undisturbed_start_works_and_its_process_is_kept_across_its_own_branch_switch() {
    alone("an_undisturbed_start_works_and_its_process_is_kept_across_its_own_branch_switch", || {
        let mut s = stand(usize::MAX, |_, _, _| unreachable!());
        let scope = s.scope.clone();
        let first = s.turn("req_v19_first", &scope);
        s.assert_answered(&first);
        git(&s.checkout, &["switch", "-qc", "worker-own-choice"]);
        let second = s.turn("req_v19_second", &scope);
        assert_cwd_answer(&s.events(&second), &s.checkout.join("app"));
        assert_eq!(turn_start_trace::timing(&second).unwrap()["outcome"], "kept_cli");
        s.close(&second);
    });
}
