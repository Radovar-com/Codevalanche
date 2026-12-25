//! n10-G2b: zones per agent and file versions in a folder without Git
//! (K10.3, K0.3; G2b.1–G2b.8, and n10_g2a_04 moved here). The engine over a
//! host that keeps the real turn journal (`codevalanche-fs-journal`) the way
//! the shell does: every agent run opens a turn in the project folder, scoped
//! to the agent's zone when it has one; a run whose turn cannot be opened
//! goes on without one (never refused).
use crate::engine::{FileRestore, Observation, Ports, Role, RunStart, TurnFiles};
use crate::engine_tests::{args, Fake, WS};
use crate::error::MissionsResult;
use crate::model::{AgentState, Project, COORDINATOR};
use crate::{tools, CoordinatorTurn, Missions};
use codevalanche_fs_journal::turn::{PathRestore, TurnStatus, TurnStore};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const PID: u32 = 11;

struct Host {
    fake: Fake,
    turns: TurnStore,
    /// Runs that opened a turn in the journal.
    journaled: Mutex<Vec<String>>,
    starts: Mutex<Vec<RunStart>>,
    folder: PathBuf,
}

impl Host {
    /// The run's process ends: the shell closes its turn, then the runtime says it finished.
    fn end(&self, run: &str) {
        if self.journaled.lock().unwrap().iter().any(|r| r == run) {
            self.turns.finish(run, self.fake.now_ms()).unwrap();
        }
        self.fake.finish(run);
    }
}

impl Ports for Host {
    fn now_ms(&self) -> i64 {
        self.fake.now_ms()
    }
    fn create_conversation(&self, project: &Project, title: &str, key: &str) -> MissionsResult<String> {
        self.fake.create_conversation(project, title, key)
    }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        unreachable!("no Git here")
    }
    fn start_run(&self, project: &Project, start: &RunStart) -> MissionsResult<String> {
        let run = self.fake.start_run(project, start)?;
        if start.role == Role::Agent {
            let now = self.fake.now_ms();
            let zone: Vec<PathBuf> = start.zone.iter().map(PathBuf::from).collect();
            let opened = if zone.is_empty() { self.turns.begin_with_owner(&run, now, PID) } else { self.turns.begin_scoped(&run, now, PID, &zone) };
            match opened {
                Ok(_) => self.journaled.lock().unwrap().push(run.clone()),
                // As the shell: another turn holds the folder, so this run goes on
                // without its own, and that turn is shared.
                Err(_) => {
                    let _ = self.turns.share_active(now);
                }
            }
        }
        self.starts.lock().unwrap().push(start.clone());
        Ok(run)
    }
    fn observe(&self, run_id: &str) -> Option<Observation> {
        self.fake.observe(run_id)
    }
    fn steer(&self, run_id: &str, message: &str) -> bool {
        self.fake.steer(run_id, message)
    }
    fn cancel(&self, run_id: &str) {
        self.fake.cancel(run_id)
    }
    fn post(&self, project: &Project, message_id: &str, body: &str) -> MissionsResult<()> {
        self.fake.post(project, message_id, body)
    }
    fn append_memory(&self, project: &Project, file: &str, line: &str) -> MissionsResult<String> {
        self.fake.append_memory(project, file, line)
    }
    fn files_written(&self, project: &Project, run_id: &str) -> Vec<String> {
        self.fake.files_written(project, run_id)
    }
    fn project_folder(&self, _: &Project) -> Option<String> {
        Some(self.folder.display().to_string())
    }
    fn turn_files(&self, _: &Project, run_id: &str) -> Option<TurnFiles> {
        let record = self.turns.list().ok()?.into_iter().find(|t| t.id == run_id)?;
        let shown = |p: &PathBuf| p.to_string_lossy().replace('\\', "/");
        Some(TurnFiles {
            finished: record.status != TurnStatus::Active,
            scoped: !record.scope.is_empty(),
            inside: record.changes.iter().map(|c| shown(&c.path)).collect(),
            outside: record.outside_changes.iter().map(shown).collect(),
        })
    }
    fn restore_file(&self, _: &Project, run_id: &str, path: &str, _folder: Option<&str>) -> MissionsResult<FileRestore> {
        let id = format!("{run_id}-restore-{}", self.fake.now_ms());
        Ok(match self.turns.restore_path(run_id, &id, Path::new(path), self.fake.now_ms()).unwrap() {
            PathRestore::Restored(_) => FileRestore::Restored { undo: id },
            PathRestore::ChangedSince => FileRestore::ChangedSince,
            PathRestore::NoSnapshot => FileRestore::NoSnapshot,
        })
    }
}

struct World {
    _store: tempfile::TempDir,
    _state: tempfile::TempDir,
    folder: tempfile::TempDir,
    missions: Missions,
    host: Arc<Host>,
}

/// A project folder without Git: `docs/guide.md`, `src/main.rs`, `a.txt`.
fn world() -> World {
    let folder = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(folder.path().join("docs")).unwrap();
    std::fs::create_dir_all(folder.path().join("src/a")).unwrap();
    std::fs::write(folder.path().join("docs/guide.md"), "guide v1\n").unwrap();
    std::fs::write(folder.path().join("src/main.rs"), "main v1\n").unwrap();
    std::fs::write(folder.path().join("a.txt"), "a v1\n").unwrap();
    let state = tempfile::tempdir().unwrap();
    let store = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.advance_for_tests(1_000_000);
    let turns = TurnStore::open(folder.path(), state.path()).unwrap();
    let host = Arc::new(Host { fake, turns, journaled: Mutex::default(), starts: Mutex::default(), folder: folder.path().to_path_buf() });
    let missions = Missions::new(crate::store_tests::open(&store), host.clone());
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: "run_coord_1".into(),
            model_id: Some("anthropic/claude".into()),
            words: "Build it.".into(),
            by_missions: false,
        })
        .unwrap();
    World { _store: store, _state: state, folder, missions, host }
}

impl World {
    fn start(&self, call: &str, agents: Value) -> Value {
        tools::call(&self.missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})))
    }
    fn agent(&self, title: &str) -> crate::model::Agent {
        self.missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap()
    }
    fn write(&self, path: &str, text: &str) {
        let full = self.folder.path().join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, text).unwrap();
    }
    /// The agent's own edit tool writes `path` (the runtime reports it in `files_written`).
    fn agent_writes(&self, title: &str, path: &str, text: &str) {
        self.write(path, text);
        let run = self.agent(title).run_id.unwrap();
        self.host.fake.w().written.entry(run).or_default().push(path.to_owned());
    }
    fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.folder.path().join(path)).unwrap_or_default()
    }
    /// The agent's current run ends; the poll sees it.
    fn end(&self, title: &str) {
        let run = self.agent(title).run_id.unwrap();
        self.host.end(&run);
        self.host.fake.advance_for_tests(1_000);
        self.missions.tick(WS).unwrap();
    }
    fn last_turn(&self, title: &str) -> crate::turns::TurnRecord {
        let agent = self.agent(title);
        self.missions.store.agent_turns(WS, &agent.agent_id).unwrap().into_iter().last().unwrap()
    }
    /// What the Coordinator was told (waiting in its inbox or already in a wake prompt).
    fn told(&self) -> String {
        let waiting: Vec<String> = self.missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().map(|i| i.body).collect();
        let delivered: Vec<String> = self.host.starts.lock().unwrap().iter().filter(|s| s.role == Role::Coordinator).map(|s| s.prompt.clone()).collect();
        [waiting, delivered].concat().join("\n")
    }
    fn verify(&self, call: &str, title: &str) -> Value {
        let agent = self.agent(title);
        tools::call(&self.missions, WS, call, "missions_verify_agent",
            // n10 D1 (K6): a passed check names what it covers and its evidence.
            &args(json!({"agent": agent.agent_id, "outcome": "passed", "note": "Ran the tests: 3 passed.", "covers": "its task", "check": {"kind": "read"}})))
    }
    fn restore(&self, call: &str, title: &str, turn: u64, path: &str) -> Value {
        let agent = self.agent(title);
        tools::call(&self.missions, WS, call, "missions_restore_file", &args(json!({"agent": agent.agent_id, "turn": turn, "path": path})))
    }
}

#[test]
fn n10_g2b_01_disjoint_zones_run_in_parallel() {
    let w = world();
    let answer = w.start("call_1", json!([
        {"title": "Docs", "instructions": "Write the docs.", "zone": ["docs"]},
        {"title": "Code", "instructions": "Write the code.", "zone": ["src"]},
    ]));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(w.agent("Docs").state, AgentState::Working);
    assert_eq!(w.agent("Code").state, AgentState::Working, "{:?}", w.agent("Code").waiting_reason);
    // Each run carries its zone to the shell, and each has its own turn.
    let zones: Vec<Vec<String>> = w.host.starts.lock().unwrap().iter().filter(|s| s.role == Role::Agent).map(|s| s.zone.clone()).collect();
    assert_eq!(zones, vec![vec!["docs".to_owned()], vec!["src".to_owned()]]);
    assert_eq!(w.host.journaled.lock().unwrap().len(), 2);
    // The agent is told its zone in its first message.
    let first = w.host.starts.lock().unwrap()[0].prompt.clone();
    assert!(first.contains("Your zone: docs"), "{first}");
    assert_eq!(answer["agents"][0]["zone"], json!(["docs"]), "{answer}");
}

#[test]
fn n10_g2b_02_overlapping_zones_work_at_once() {
    let w = world();
    w.start("call_1", json!([
        {"title": "Outer", "instructions": "All of src.", "zone": ["src"]},
        {"title": "Inner", "instructions": "Only src/a.", "zone": ["src/a"]},
    ]));
    // Sol 24 Nov 2026, item 4: no queue in a shared folder, like Claude Code
    // sessions in one folder; a file both write is told (`shared_files`).
    assert_eq!(w.agent("Outer").state, AgentState::Working);
    let inner = w.agent("Inner");
    assert_eq!(inner.state, AgentState::Working, "{:?}", inner.waiting_reason);
    assert_eq!(inner.waiting_reason, None);
}

#[test]
fn n10_g2b_03_no_zone_works_at_once_too() {
    let w = world();
    w.start("call_1", json!([
        {"title": "Zoned", "instructions": "Only src.", "zone": ["src"]},
        {"title": "Whole", "instructions": "Anything."},
    ]));
    assert_eq!(w.agent("Zoned").state, AgentState::Working);
    assert_eq!(w.agent("Whole").state, AgentState::Working);
    assert_eq!(w.agent("Whole").waiting_reason, None);
}

#[test]
fn n10_g2b_04_overlap_compares_path_components() {
    use crate::zones::overlaps;
    let z = |paths: &[&str]| paths.iter().map(|p| p.to_string()).collect::<Vec<_>>();
    assert!(overlaps(&z(&["Src/A"]), &z(&["src/a/b"])), "a prefix, without letter case");
    assert!(!overlaps(&z(&["src/ab"]), &z(&["src/a"])), "components, not characters");
    assert!(overlaps(&z(&["src\\a"]), &z(&["src/a/"])), "either slash, a trailing slash");
    assert!(overlaps(&z(&["docs"]), &z(&["docs"])));
    assert!(!overlaps(&z(&["docs", "README.md"]), &z(&["src", "readme.mdx"])));
    assert!(overlaps(&z(&[]), &z(&["src"])), "no zone is the whole folder");
    assert!(overlaps(&z(&[]), &z(&[])));
}

#[test]
fn n10_g2b_05_wildcard_zone_refused() {
    let w = world();
    for zone in [json!(["src/*.rs"]), json!(["../outside"]), json!(["/etc"]), json!(["C:\\x"]), json!([""]), json!("src")] {
        let answer = w.start(&format!("call_{zone}"), json!([{"title": "Bad", "instructions": "Do it.", "zone": zone}]));
        assert_eq!(answer["ok"], false, "{zone}: {answer}");
        assert!(answer["error"].as_str().unwrap().contains("zone"), "{answer}");
    }
    assert!(w.missions.store.agents(WS).unwrap().is_empty());
}

#[test]
fn n10_g2b_06_write_outside_zone_reported_not_blocked() {
    let w = world();
    w.start("call_1", json!([{"title": "Docs", "instructions": "Write the docs.", "zone": ["docs"]}]));
    w.write("docs/guide.md", "guide v2\n");
    w.write("src/x.rs", "outside\n");
    w.end("Docs");
    let turn = w.last_turn("Docs");
    assert_eq!(turn.facts["out_of_zone"], json!(["src/x.rs"]), "{:?}", turn.facts);
    assert!(w.told().contains("src/x.rs"), "decide: {}", w.told());
    // Not stopped, not failed: the turn ended as it ended.
    assert_eq!(turn.end, Some(crate::turns::TurnEnd::Finished));
    assert_ne!(w.agent("Docs").state, AgentState::Failed);
    assert_eq!(w.read("src/x.rs"), "outside\n", "nothing undone");
    // n10_g2a_04 (moved here): another program's change during the turn is said too.
    w.missions.message_agent(WS, &w.agent("Docs").agent_id, "More docs.", false).unwrap();
    w.write("a.txt", "changed by another program\n");
    w.end("Docs");
    assert_eq!(w.last_turn("Docs").facts["out_of_zone"], json!(["a.txt"]));
    assert!(w.told().contains("a.txt"), "{}", w.told());
}

#[test]
fn n10_g2b_07_same_file_two_turns_blocks_both_checks() {
    let w = world();
    w.start("call_1", json!([
        {"title": "Docs", "instructions": "Docs.", "zone": ["docs"]},
        {"title": "Code", "instructions": "Code.", "zone": ["src"]},
    ]));
    // Both write a.txt while both work.
    w.write("a.txt", "from both\n");
    w.end("Docs");
    w.write("a.txt", "from both, again\n");
    w.end("Code");
    for title in ["Docs", "Code"] {
        assert_eq!(w.last_turn(title).facts["write_conflict"], json!(["a.txt"]), "{title}");
        let answer = w.verify(&format!("call_v_{title}"), title);
        assert_eq!(answer["ok"], false, "{answer}");
        assert!(answer["error"].as_str().unwrap().contains("write_conflict"), "{answer}");
    }
    assert!(w.told().contains("a.txt"), "{}", w.told());
    // A new turn of that agent can pass again.
    w.missions.message_agent(WS, &w.agent("Docs").agent_id, "Check a.txt and redo your part.", false).unwrap();
    w.write("docs/guide.md", "guide v3\n");
    w.end("Docs");
    let answer = w.verify("call_v_again", "Docs");
    assert_eq!(answer["ok"], true, "{answer}");
}

/// The Coordinator's note failed to be written once: the conflict is still told, once, and the
/// check that had passed no longer counts.
#[test]
fn n10_g2b_07b_a_conflict_that_could_not_be_written_is_told_on_the_next_poll() {
    use crate::told_when_done_tests::{breaks, notes, works_again};
    let w = world();
    w.start("call_1", json!([
        {"title": "Docs", "instructions": "Docs.", "zone": ["docs"]},
        {"title": "Code", "instructions": "Code.", "zone": ["src"]},
    ]));
    w.write("a.txt", "from both\n");
    w.end("Docs");
    let answer = w.verify("call_v", "Docs");
    assert_eq!(answer["ok"], true, "control: nothing is known against it yet: {answer}");
    w.write("a.txt", "from both, again\n");
    breaks(&w.missions, "INSERT ON missions_inbox WHEN NEW.kind LIKE 'zone:%'");
    w.host.end(&w.agent("Code").run_id.unwrap());
    let _ = w.missions.tick(WS);
    works_again(&w.missions);
    for _ in 0..3 {
        w.missions.tick(WS).unwrap();
    }
    assert_eq!(notes(&w.missions, "body LIKE '%both changed a.txt%'"), 1);
    let docs = w.agent("Docs");
    let checks = w.missions.store.agent_checks(WS, &docs.agent_id).unwrap();
    assert_eq!(crate::dimensions::verification_of(&checks, docs.requirement_rev), "stale");
}

/// One agent without a zone, two turns that change `a.txt`.
fn two_turns() -> World {
    let w = world();
    w.start("call_1", json!([{"title": "One", "instructions": "Turn one."}]));
    w.write("a.txt", "a v2\n");
    w.end("One");
    w.missions.message_agent(WS, &w.agent("One").agent_id, "Turn two.", false).unwrap();
    w.write("a.txt", "a v3\n");
    w.end("One");
    w
}

#[test]
fn n10_g2b_08_restore_returns_pre_turn_content() {
    let w = two_turns();
    let answer = w.restore("call_r", "One", 2, "a.txt");
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(w.read("a.txt"), "a v2\n", "the content before turn 2");
    // A row in the Coordinator's chat says so.
    let posts = w.host.fake.w().posts.clone();
    assert!(posts.iter().any(|(_, body)| body.contains("a.txt")), "{posts:?}");
}

#[test]
fn n10_g2b_09_restore_refused_if_changed_since() {
    let w = two_turns();
    w.write("a.txt", "a v4 by the owner\n");
    let answer = w.restore("call_r", "One", 2, "a.txt");
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["code"], "changed_since", "{answer}");
    assert_eq!(w.read("a.txt"), "a v4 by the owner\n", "untouched");
}

#[test]
fn n10_g2b_10_restore_is_journaled() {
    let w = two_turns();
    let answer = w.restore("call_r", "One", 2, "a.txt");
    let undo = answer["undo"].as_str().unwrap().to_owned();
    w.host.turns.undo(&undo, w.host.fake.now_ms() + 1).unwrap();
    assert_eq!(w.read("a.txt"), "a v3\n", "the content after turn 2 is back");
}

#[test]
fn n10_g2b_11_no_snapshot_is_said() {
    let w = world();
    // Two agents without zones in a folder that is not a repository go one at a
    // time; a Coordinator-side writer shares the folder: the turn has no snapshot.
    w.start("call_1", json!([{"title": "One", "instructions": "Turn one."}]));
    w.host.turns.share_active(w.host.fake.now_ms()).unwrap();
    w.write("a.txt", "a v2\n");
    w.end("One");
    let answer = w.restore("call_r", "One", 1, "a.txt");
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["code"], "no_snapshot", "{answer}");
    let unknown = w.restore("call_r2", "One", 9, "a.txt");
    assert_eq!(unknown["ok"], false, "{unknown}");
}

#[test]
fn n10_g2b_12_catalog_offers_zone_and_restore() {
    let catalog: Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let tools: Vec<&Value> = catalog["missions"].as_array().unwrap().iter().collect();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, crate::tools::NAMES.to_vec(), "the catalog's order");
    let start = tools.iter().find(|t| t["name"] == "missions_start_agents").unwrap();
    let zone = &start["inputSchema"]["properties"]["agents"]["items"]["properties"]["zone"];
    assert_eq!(zone["type"], "array", "{zone}");
    assert_eq!(zone["maxItems"], crate::zones::ZONE_MAX_PATHS);
    let restore = tools.iter().find(|t| t["name"] == "missions_restore_file").unwrap();
    assert_eq!(restore["inputSchema"]["required"], json!(["agent", "turn", "path"]));
    let playbook = crate::text::playbook(&w_project(), true);
    assert!(playbook.contains("zone") && playbook.contains("missions_restore_file"), "{playbook}");
}

fn w_project() -> Project {
    world().missions.store.project(WS).unwrap().unwrap()
}

/// Proba 11 (G2a.2, G2b.8): two agents in one folder without Git work at
/// once (since 24 Nov 2026), and while the first works the owner changes a file. When its turn ends the
/// Coordinator is told that file changed by someone else; the file the agent
/// wrote itself is not named. Nothing is stopped; the second agent starts.
#[test]
fn n10_p11_outside_change_during_a_turn_is_told() {
    let w = world();
    w.start("call_1", json!([
        // Two zones that do not overlap: each has its own turn in the journal,
        // so the owner's change below is in First's turn only.
        {"title": "First", "instructions": "Write the guide.", "zone": ["docs", "src"]},
        {"title": "Second", "instructions": "Then the tests.", "zone": ["tests"]},
    ]));
    assert_eq!(w.agent("Second").state, AgentState::Working, "no queue in the folder");
    w.agent_writes("First", "docs/guide.md", "guide by the agent\n");
    w.write("src/main.rs", "main changed by the owner meanwhile\n");
    w.end("First");
    let told = w.told();
    assert!(told.contains("src/main.rs"), "the owner's change is said: {told}");
    assert!(!told.contains("docs/guide.md"), "the agent's own write is not: {told}");
    assert_eq!(w.last_turn("First").facts["changed_by_others"], json!(["src/main.rs"]));
    assert_eq!(w.agent("Second").state, AgentState::Working, "nothing is stopped");
}

/// Proba 11 with a zone: the owner changes a file inside the agent's zone
/// while it works (the journal alone counts it as the agent's).
#[test]
fn n10_p11_outside_change_inside_the_zone_is_told() {
    let w = world();
    w.start("call_1", json!([{"title": "Docs", "instructions": "Docs.", "zone": ["docs"]}]));
    w.agent_writes("Docs", "docs/guide.md", "guide by the agent\n");
    w.write("docs/owner.md", "the owner's note\n");
    w.end("Docs");
    assert_eq!(w.last_turn("Docs").facts["changed_by_others"], json!(["docs/owner.md"]));
    assert!(w.told().contains("docs/owner.md"), "{}", w.told());
}

/// No false alarm: a turn that changed only what the agent wrote says
/// nothing, and a turn whose writes the runtime did not report (none known)
/// is not judged.
#[test]
fn n10_p11_own_writes_or_unknown_writes_say_nothing() {
    let w = world();
    w.start("call_1", json!([{"title": "Docs", "instructions": "Docs.", "zone": ["docs"]}]));
    w.agent_writes("Docs", "docs/guide.md", "guide v2\n");
    w.end("Docs");
    assert!(w.last_turn("Docs").facts.get("changed_by_others").is_none());
    w.missions.message_agent(WS, &w.agent("Docs").agent_id, "More.", false).unwrap();
    w.write("docs/guide.md", "guide v3, writer not reported\n");
    w.end("Docs");
    assert!(w.last_turn("Docs").facts.get("changed_by_others").is_none(), "unknown writer: not judged");
    assert!(!w.told().contains("changed by someone else"), "{}", w.told());
}

/// RV4 PC-1 (p11): the runtime may report the agent's own writes in
/// Windows form (`docs\\guide.md`) or as `./docs/guide.md`; they are still its
/// own, never "changed by someone else".
#[test]
fn n10_p11_own_writes_in_windows_or_dot_form_are_its_own() {
    let w = world();
    w.start("call_1", json!([{"title": "Docs", "instructions": "Docs."}]));
    w.write("docs/guide.md", "guide v2\n");
    w.write("docs/notes.md", "notes v2\n");
    let run = w.agent("Docs").run_id.unwrap();
    w.host.fake.w().written.entry(run).or_default().extend(["docs\\guide.md".to_owned(), "./docs/notes.md".to_owned()]);
    w.end("Docs");
    assert!(w.last_turn("Docs").facts.get("changed_by_others").is_none(), "{:?}", w.last_turn("Docs").facts);
    assert!(!w.told().contains("did not write itself"), "{}", w.told());
}

/// The zone notices reach the Coordinator: a `zone:<agent>` notice first in a
/// wake names its agent, so it is never dropped as an orphan (found with
/// proba 11: an out-of-zone notice ahead of the agent's own finish was lost).
#[test]
fn n10_g2b_14_zone_notice_first_in_a_wake_is_not_dropped() {
    let w = world();
    // Another agent still works, so "Docs" finishing is only `inform` and the
    // zone notice (a `decide`) heads the Coordinator's next wake.
    w.start("call_1", json!([
        {"title": "Docs", "instructions": "Docs.", "zone": ["docs"]},
        {"title": "Code", "instructions": "Code.", "zone": ["src"]},
    ]));
    w.write("a.txt", "outside both zones\n");
    w.end("Docs");
    w.host.fake.finish("run_coord_1");
    for _ in 0..3 {
        w.host.fake.advance_for_tests(60_000);
        w.missions.tick(WS).unwrap();
    }
    let orphaned: Vec<String> = w.missions.store.read(|c| {
        let mut st = c.prepare("SELECT kind FROM missions_inbox WHERE delivered_run_id = 'orphan'")?;
        let rows = st.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect()
    }).unwrap();
    assert!(orphaned.is_empty(), "dropped unread: {orphaned:?}");
    assert!(w.told().contains("a.txt"), "{}", w.told());
}

/// Round 2 (16 Nov 2026, section 9): `agents-log.md` said "files: none" for
/// turns that changed files through a command (a shell `echo`, a commit):
/// the log read only the files the CLI's own edit tools wrote. The journal's
/// record of what the turn changed is now part of what the app saw.
#[test]
fn n10_r2_07_agents_log_names_files_a_command_changed() {
    let w = world();
    w.start("call_1", json!([{"title": "Env", "instructions": "Write .env with a fake key.", "zone": ["docs"]}]));
    std::fs::write(w.folder.path().join("docs/.env"), "KEY=fake\n").unwrap();
    w.end("Env");
    w.missions.tick(WS).unwrap();
    let log: Vec<String> = w.host.fake.w().memory.iter().filter(|(f, _)| f == "agents-log.md").map(|(_, l)| l.clone()).collect();
    assert_eq!(log.len(), 1, "{log:?}");
    assert!(log[0].contains("files: docs/.env"), "{}", log[0]);
}

/// RV2b on 0004: two agents in two zones at once; the journal sees the whole
/// folder, so Docs' line named Code's file too ("files: docs/a.md, src/x.rs").
#[test]
fn n10_r2_10_agents_log_keeps_out_files_of_a_parallel_agent_in_another_zone() {
    let w = world();
    w.start("call_1", json!([
        {"title": "Docs", "instructions": "Write the docs.", "zone": ["docs"]},
        {"title": "Code", "instructions": "Write the code.", "zone": ["src"]},
    ]));
    std::fs::write(w.folder.path().join("docs/a.md"), "a\n").unwrap();
    std::fs::write(w.folder.path().join("src/x.rs"), "x\n").unwrap();
    w.end("Docs");
    w.end("Code");
    let log: Vec<String> = w.host.fake.w().memory.iter().filter(|(f, _)| f == "agents-log.md").map(|(_, l)| l.clone()).collect();
    let docs = log.iter().find(|l| l.contains("\"Docs\"")).expect("Docs line");
    assert!(docs.contains("docs/a.md"), "{docs}");
    assert!(!docs.contains("src/x.rs"), "{docs}");
}

/// Round 4 on 1.1.69.8 (P2/J3): turn 2 changed both files with a command and
/// its line said "files: none". The runtime said the run ended before the
/// shell closed its journal turn; the line now waits for the journal.
#[test]
fn n10_r4_05_agents_log_waits_for_the_journal_to_close_the_turn() {
    let w = world();
    w.start("call_1", json!([{"title": "Fix", "instructions": "Add the final newline.", "zone": ["docs"]}]));
    std::fs::write(w.folder.path().join("docs/guide.md"), "guide v2\n").unwrap();
    let run = w.agent("Fix").run_id.unwrap();
    // The runtime says the run ended; the shell has not closed its turn yet.
    w.host.fake.finish(&run);
    w.host.fake.advance_for_tests(1_000);
    w.missions.tick(WS).unwrap();
    let log = |w: &World| -> Vec<String> { w.host.fake.w().memory.iter().filter(|(f, _)| f == "agents-log.md").map(|(_, l)| l.clone()).collect() };
    assert!(log(&w).is_empty(), "no line before the journal closed the turn: {:?}", log(&w));
    w.host.turns.finish(&run, w.host.fake.now_ms()).unwrap();
    w.missions.tick(WS).unwrap();
    w.missions.tick(WS).unwrap();
    let lines = log(&w);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("files: docs/guide.md"), "{}", lines[0]);
}

/// 1.1.69.9 re-probe (R5-P2 turn 3, "files: none"): a turn that changed
/// files only with a shell command, when the journal kept no turn for the run
/// (here it shares the turn something else holds): its agents-log line names
/// the files its report lists that changed on disk while it ran, found in its
/// zone; a listed file that did not change then is left out.
#[test]
fn n10_r5_03_agents_log_names_report_files_changed_during_the_turn_without_a_journal_turn() {
    let w = world();
    w.host.turns.begin_with_owner("owner-run", w.host.fake.now_ms(), PID).unwrap();
    w.start("call_1", json!([{"title": "Sharer", "instructions": "Add the final newline.", "zone": ["docs"]}]));
    let run = w.agent("Sharer").run_id.unwrap();
    assert!(!w.host.journaled.lock().unwrap().iter().any(|r| r == &run), "no journal turn of its own");
    w.host.fake.advance_for_tests(1_000);
    // `printf 'guide v2\n' > guide.md`, run in docs/: on disk now, by no edit tool.
    let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(w.host.fake.now_ms() as u64);
    std::fs::write(w.folder.path().join("docs/guide.md"), "guide v2\n").unwrap();
    std::fs::File::options().write(true).open(w.folder.path().join("docs/guide.md")).unwrap().set_modified(at).unwrap();
    std::fs::write(w.folder.path().join("docs/old.md"), "old\n").unwrap();
    std::fs::File::options().write(true).open(w.folder.path().join("docs/old.md")).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap();
    let absolute = w.folder.path().join("docs/guide.md").display().to_string();
    let answer = format!("Done.\n\n```{}\n{}\n```\n", crate::text::REPORT_BLOCK_LABEL, json!({"status": "done", "summary": "ok", "changed_files": ["guide.md", "old.md", absolute, "C:/Windows/win.ini", "/etc/hostname"], "tests": [], "result": "ok", "remaining": [], "questions": []}));
    let seq = w.host.fake.w().runs.get(&run).map_or(1, |o| o.seq + 1);
    w.host.fake.set(&run, crate::engine::Phase::Finished, &answer, seq);
    w.host.fake.advance_for_tests(1_000);
    w.missions.tick(WS).unwrap();
    let lines: Vec<String> = w.host.fake.w().memory.iter().filter(|(f, l)| f == "agents-log.md" && l.contains("Sharer")).map(|(_, l)| l.clone()).collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let files = lines[0].split("files: ").nth(1).unwrap().split(';').next().unwrap();
    assert_eq!(files, "docs/guide.md", "{}: an absolute path (RV2b r5) is never read or listed", lines[0]);
}

/// RV2b on r5: with no zone, a report path that is absolute (`/etc/x`,
/// `C:/…`, or the project's own file named by its full path) is never read
/// or listed; only paths inside the agent's folder are.
#[test]
fn n10_r5_03b_absolute_report_paths_are_never_read_without_a_zone() {
    let w = world();
    w.host.turns.begin_with_owner("owner-run", w.host.fake.now_ms(), PID).unwrap();
    w.start("call_1", json!([{"title": "Whole", "instructions": "Fix the guide."}]));
    let run = w.agent("Whole").run_id.unwrap();
    w.host.fake.advance_for_tests(1_000);
    let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(w.host.fake.now_ms() as u64);
    let guide = w.folder.path().join("docs/guide.md");
    std::fs::write(&guide, "guide v2\n").unwrap();
    std::fs::File::options().write(true).open(&guide).unwrap().set_modified(at).unwrap();
    let report = json!({"status": "done", "summary": "ok", "changed_files": [guide.display().to_string(), "/etc/hostname", "C:/Windows/win.ini", "\\\\server\\share\\x", "docs/guide.md"], "tests": [], "result": "ok", "remaining": [], "questions": []});
    let answer = format!("Done.\n\n```{}\n{report}\n```\n", crate::text::REPORT_BLOCK_LABEL);
    let seq = w.host.fake.w().runs.get(&run).map_or(1, |o| o.seq + 1);
    w.host.fake.set(&run, crate::engine::Phase::Finished, &answer, seq);
    w.host.fake.advance_for_tests(1_000);
    w.missions.tick(WS).unwrap();
    let lines: Vec<String> = w.host.fake.w().memory.iter().filter(|(f, l)| f == "agents-log.md" && l.contains("Whole")).map(|(_, l)| l.clone()).collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let files = lines[0].split("files: ").nth(1).unwrap().split(';').next().unwrap();
    assert_eq!(files, "docs/guide.md", "{}", lines[0]);
}
