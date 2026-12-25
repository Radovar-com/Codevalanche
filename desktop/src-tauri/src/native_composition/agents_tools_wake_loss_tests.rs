//! What an agent was told is scheduled, and what its monitor read, over the
//! shell's real store and prompt queue: a store that cannot be written or read
//! now, and a process that ends between two steps.
use super::*;

struct World {
    temp: tempfile::TempDir,
    ctx: ProjectsContext,
    manifest: Value,
    chat: String,
    root: PathBuf,
    contexts: HashMap<String, ProjectsContext>,
    owner: Owner,
    binding: Binding,
    template: Value,
}
impl World {
    fn new() -> Self {
        let temp = temp_root();
        let ctx = projects(temp.path());
        let manifest = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Wake store"})).unwrap()["workspace"].clone();
        let wid = manifest["id"].as_str().unwrap().to_owned();
        let root = ctx.root(&manifest).unwrap();
        let store = codevalanche_conversations::Context::new(ctx.clone());
        let chat = codevalanche_conversations::conversations::create(&store, &wid, &json!({"title":"Build watcher"})).unwrap()["id"].as_str().unwrap().to_owned();
        let key = owner_key("local-dev", "local-user");
        let text = root.to_string_lossy().into_owned();
        let template = wake_template(&run_state("run_a", "local-user", &wid, &chat, &text)).unwrap();
        Self {
            contexts: HashMap::from([(key.clone(), ctx.clone())]),
            owner: Owner::default(),
            binding: Binding { owner_key: key, workspace_id: wid, workspace_root: text, conversation_id: chat.clone() },
            temp, ctx, manifest, chat, root, template,
        }
    }
    fn profile(&self) -> PathBuf {
        self.temp.path().join("wakes")
    }
    fn file(&self) -> PathBuf {
        self.profile().join(STORE_FILE)
    }
    fn run<R>(&self, scheduler: &mut Scheduler, f: impl FnOnce(&mut Scheduler, &ShellWakePorts<'_>) -> R) -> R {
        let profile = self.profile();
        f(scheduler, &ShellWakePorts { contexts: &self.contexts, user_data: Some(&profile), owner: Some(&self.owner) })
    }
    fn schedule(&self, scheduler: &mut Scheduler, reason: &str) -> Value {
        let arguments = json!({"delaySeconds":3600,"reason":reason});
        self.run(scheduler, |s, p| s.schedule_timer(p, &self.binding, &self.template, arguments.as_object().unwrap()))
    }
    fn pending(&self, scheduler: &mut Scheduler) -> Vec<String> {
        let listed = self.run(scheduler, |s, p| s.list(p, &self.binding));
        listed["result"]["pending"].as_array().unwrap_or_else(|| panic!("{listed}")).iter().map(|e| e["reason"].as_str().unwrap().to_owned()).collect()
    }
    fn tick(&self, scheduler: &mut Scheduler) {
        self.run(scheduler, |s, p| s.tick(p));
    }
    /// The bodies the agent's queue holds.
    fn queued(&self) -> Vec<String> {
        let snapshot = queue::read(&self.ctx, &self.manifest, &self.chat).unwrap();
        snapshot["rows"].as_array().unwrap().iter().map(|r| r["payload"]["body"].as_str().unwrap().to_owned()).collect()
    }
    /// A store another process saved: one timer due an hour ago.
    fn save_due_timer(&self) {
        let ago = |hours: i64| codevalanche_agent_runtime::wakes::scheduler::iso(chrono_ms(&now_iso()) - hours * 3_600_000);
        let entry = json!({"ownerKey":self.binding.owner_key,"workspaceId":self.binding.workspace_id,"workspaceRoot":self.binding.workspace_root,
            "conversationId":self.chat,"id":"wake_due","kind":"timer","note":"check the build","createdAt":ago(2),"template":self.template,"dueAt":ago(1)});
        std::fs::create_dir_all(self.profile()).unwrap();
        std::fs::write(self.file(), json!({"version":1,"entries":[entry]}).to_string()).unwrap();
    }
}
/// No waiting between a monitor's lines: the steps are the test's.
fn quick() -> Scheduler {
    Scheduler::new(Limits { poll: 0, quiet: 0, min_interval: 0, retry: 0, ..Limits::default() })
}

#[test]
fn a_wake_up_that_could_not_be_saved_is_not_called_scheduled() {
    let w = World::new();
    let mut now = Scheduler::new(Limits::default());
    assert!(w.pending(&mut now).is_empty());
    // The profile cannot be written: a file stands where its folder was.
    std::fs::write(w.profile(), "x").unwrap();
    let refused = w.schedule(&mut now, "check the build");
    assert_eq!(refused["ok"], false, "the agent is told the truth: {refused}");
    let monitor = json!({"file":"build.log","reason":"watch"});
    let refused = w.run(&mut now, |s, p| s.start_monitor(p, &w.binding, &w.template, monitor.as_object().unwrap()));
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(w.pending(&mut now).is_empty(), "nothing fires that the agent was told is not there");
    // Tried again once the disk is back: one, also after a restart.
    std::fs::remove_file(w.profile()).unwrap();
    assert_eq!(w.schedule(&mut now, "check the build")["ok"], true);
    assert_eq!(w.pending(&mut Scheduler::new(Limits::default())), ["check the build"]);
}

#[test]
fn saved_wake_ups_that_cannot_be_read_now_are_not_written_over() {
    let w = World::new();
    assert_eq!(w.schedule(&mut Scheduler::new(Limits::default()), "from before")["ok"], true);
    // The next process finds the file unreadable for a moment.
    let aside = w.profile().join("aside");
    std::fs::rename(w.file(), &aside).unwrap();
    std::fs::create_dir(w.file()).unwrap();
    let mut next = Scheduler::new(Limits::default());
    let refused = w.schedule(&mut next, "too early");
    let listed = w.run(&mut next, |s, p| s.list(p, &w.binding));
    std::fs::remove_dir(w.file()).unwrap();
    std::fs::rename(&aside, w.file()).unwrap();
    assert_eq!(w.schedule(&mut next, "new")["ok"], true);
    assert_eq!(w.pending(&mut Scheduler::new(Limits::default())), ["from before", "new"], "the saved one is still there");
    assert_eq!((refused["ok"].clone(), listed["ok"].clone()), (json!(false), json!(false)), "not known is not none: {refused} {listed}");
    assert_eq!(w.pending(&mut next), ["from before", "new"]);
}

#[test]
fn lines_a_monitor_read_and_did_not_deliver_survive_a_restart_once() {
    let w = World::new();
    let log = w.root.join("build.log");
    std::fs::write(&log, "old\n").unwrap();
    let mut first = quick();
    let monitor = json!({"file":"build.log","reason":"watch the build"});
    let started = w.run(&mut first, |s, p| s.start_monitor(p, &w.binding, &w.template, monitor.as_object().unwrap()));
    assert_eq!(started["ok"], true, "{started}");
    // The project is paused: the lines are read and wait.
    w.owner.held.store(true, Ordering::SeqCst);
    std::fs::write(&log, "old\nERROR one\nhalf a").unwrap();
    w.run(&mut first, |s, p| s.poll_once(p));
    assert!(w.queued().is_empty());
    drop(first);
    // The app restarts twice before the project resumes; the log goes on.
    w.run(&mut quick(), |s, p| { s.resume(p); s.poll_once(p) });
    let mut last = quick();
    std::fs::write(&log, "old\nERROR one\nhalf a line\n").unwrap();
    w.run(&mut last, |s, p| { s.resume(p); s.poll_once(p) });
    w.owner.held.store(false, Ordering::SeqCst);
    for _ in 0..4 {
        w.run(&mut last, |s, p| s.poll_once(p));
    }
    let bodies = w.queued().join("\n");
    assert_eq!((bodies.matches("ERROR one").count(), bodies.matches("half a line").count()), (1, 1), "{bodies}");
    w.run(&mut quick(), |s, p| { s.resume(p); s.poll_once(p); s.poll_once(p) });
    assert_eq!(w.queued().join("\n").matches("ERROR one").count(), 1);
}

#[test]
fn a_wake_up_delivered_right_before_the_app_ended_is_not_delivered_again() {
    let w = World::new();
    w.save_due_timer();
    let before = std::fs::read(w.file()).unwrap();
    let mut first = quick();
    w.run(&mut first, |s, p| s.resume(p));
    w.tick(&mut first);
    assert_eq!(w.queued().len(), 1);
    drop(first);
    // The app ended after the queue took it and before the store said so.
    std::fs::write(w.file(), &before).unwrap();
    for _ in 0..2 {
        let mut next = quick();
        w.run(&mut next, |s, p| s.resume(p));
        while !w.pending(&mut next).is_empty() {
            w.tick(&mut next);
        }
        assert_eq!(w.queued().len(), 1, "one wake-up, one turn: {:?}", w.queued());
        assert!(w.pending(&mut next).is_empty());
    }
    // A full disk instead of a crash: saved by the clock once it can be.
    std::fs::write(w.file(), &before).unwrap();
    let mut third = quick();
    w.run(&mut third, |s, p| s.resume(p));
    let aside = w.temp.path().join("aside");
    std::fs::rename(w.profile(), &aside).unwrap();
    std::fs::write(w.profile(), "x").unwrap();
    w.tick(&mut third);
    std::fs::remove_file(w.profile()).unwrap();
    std::fs::rename(&aside, w.profile()).unwrap();
    w.tick(&mut third);
    assert!(!std::fs::read_to_string(w.file()).unwrap().contains("wake_due"), "the delivery is on disk now");
    assert_eq!(w.queued().len(), 1);
}

#[test]
fn a_monitors_new_lines_are_never_taken_for_the_ones_already_delivered() {
    let w = World::new();
    let log = w.root.join("build.log");
    std::fs::write(&log, "").unwrap();
    let mut first = quick();
    let monitor = json!({"file":"build.log","reason":"watch the build"});
    w.run(&mut first, |s, p| s.start_monitor(p, &w.binding, &w.template, monitor.as_object().unwrap()));
    w.owner.held.store(true, Ordering::SeqCst);
    std::fs::write(&log, "ERROR one\n").unwrap();
    w.run(&mut first, |s, p| s.poll_once(p));
    let before = std::fs::read(w.file()).unwrap();
    w.owner.held.store(false, Ordering::SeqCst);
    w.run(&mut first, |s, p| s.poll_once(p));
    assert_eq!(w.queued().len(), 1);
    drop(first);
    // Delivered, not recorded; after the restart the log has one line more.
    std::fs::write(w.file(), &before).unwrap();
    std::fs::write(&log, "ERROR one\nERROR two\n").unwrap();
    let mut next = quick();
    w.run(&mut next, |s, p| s.resume(p));
    for _ in 0..4 {
        w.run(&mut next, |s, p| s.poll_once(p));
    }
    let bodies = w.queued().join("\n");
    assert_eq!((bodies.matches("ERROR one").count(), bodies.matches("ERROR two").count()), (1, 1), "{bodies}");
}

#[test]
fn a_damaged_store_is_kept_beside_and_the_tool_goes_on() {
    let w = World::new();
    std::fs::create_dir_all(w.profile()).unwrap();
    std::fs::write(w.file(), "{\"version\":1,\"entries\":[{\"note\":\"from bef").unwrap();
    assert_eq!(w.schedule(&mut Scheduler::new(Limits::default()), "new")["ok"], true);
    let kept = std::fs::read_dir(w.profile()).unwrap().flatten().filter(|f| std::fs::read_to_string(f.path()).is_ok_and(|t| t.contains("from bef"))).count();
    assert_eq!(kept, 1, "what was there is not written over");
    assert_eq!(w.pending(&mut Scheduler::new(Limits::default())), ["new"]);
}
