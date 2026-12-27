//! Undo/Redo preparation over the real turn journal: dead owners' turns close, a
//! live turn stays, and nothing is stopped. Without the run host the route
//! refuses as Node does without its native host.
use super::*;
use serde_json::json;
use std::{fs, path::PathBuf};

struct Fixture {
    _temp: tempfile::TempDir,
    root: PathBuf,
    state: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let state = temp.path().join("profile");
        fs::create_dir_all(&root).unwrap();
        Self { _temp: temp, root, state }
    }
    fn store(&self) -> TurnStore {
        TurnStore::open(&self.root, &self.state).unwrap()
    }
}

/// The recovery guard's fact, as the shell authority would answer it.
struct Guard {
    dead: Vec<u32>,
    stops: std::cell::Cell<u32>,
}
impl TurnRecoveryGuard for Guard {
    fn owner_is_dead(&self, _store: &TurnStore, turn: &codevalanche_fs_journal::turn::TurnRecord) -> ProjectsResult<bool> {
        let pid = turn.owner_pid;
        self.stops.set(self.stops.get() + 1);
        if pid == u32::MAX {
            return Err(refused("turn_custody_owner_unknown"));
        }
        Ok(self.dead.contains(&pid))
    }
}

#[test]
fn a_finished_turn_without_writers_undoes_and_redoes() {
    let f = Fixture::new();
    let store = f.store();
    fs::write(f.root.join("a.txt"), b"before").unwrap();
    store.begin_with_owner("run-1", 1, std::process::id()).unwrap();
    fs::write(f.root.join("a.txt"), b"after").unwrap();
    store.finish("run-1", 2).unwrap();
    let guard = Guard { dead: vec![], stops: Default::default() };
    prepare(&guard, &store, 3, unheard).unwrap();
    assert_eq!(store.undo("run-1", 4).unwrap().status, TurnStatus::Undone);
    assert_eq!(fs::read(f.root.join("a.txt")).unwrap(), b"before");
    prepare(&guard, &store, 5, unheard).unwrap();
    store.redo("run-1", 6).unwrap();
    assert_eq!(fs::read(f.root.join("a.txt")).unwrap(), b"after");
}

#[test]
fn an_active_turn_whose_owner_died_recovers_without_any_writer_proof() {
    let f = Fixture::new();
    let store = f.store();
    fs::write(f.root.join("a.txt"), b"before").unwrap();
    store.begin_with_owner("run-1", 1, std::process::id()).unwrap();
    fs::write(f.root.join("a.txt"), b"partial").unwrap();
    let guard = Guard { dead: vec![std::process::id()], stops: Default::default() };
    prepare(&guard, &store, 2, unheard).unwrap();
    let turn = store.list().unwrap().into_iter().find(|t| t.id == "run-1").unwrap();
    assert_eq!(turn.status, TurnStatus::Complete);
    assert_eq!(fs::read(f.root.join("a.txt")).unwrap(), b"partial");
}

fn unheard(_: &str) -> ProjectsResult<Option<i64>> {
    Ok(None)
}

/// As the shell's own guard: the journal says whether the turn's owner still runs.
struct JournalGuard;
impl TurnRecoveryGuard for JournalGuard {
    fn owner_is_dead(&self, store: &TurnStore, turn: &codevalanche_fs_journal::turn::TurnRecord) -> ProjectsResult<bool> {
        Ok(!store.owner_alive(turn).unwrap())
    }
}

/// A crash left a turn in one zone, and the app came back with the process number it had: an Undo
/// closes that turn, whose own Undo still works, and leaves the agent now working in another zone alone.
#[test]
#[cfg(any(windows, target_os = "linux"))]
fn a_dead_turn_with_this_process_number_does_not_take_a_live_one_with_it() {
    let f = Fixture::new();
    let store = f.store();
    let own = std::process::id();
    for zone in ["docs", "src"] {
        fs::create_dir_all(f.root.join(zone)).unwrap();
        fs::write(f.root.join(zone).join("a.txt"), b"before").unwrap();
        store.begin_scoped(zone, now_ms(), own, &[zone.into()]).unwrap();
        fs::write(f.root.join(zone).join("a.txt"), b"by the agent").unwrap();
    }
    let manifest = fs::read_dir(f.state.join("agent-turns")).unwrap()
        .map(|state| state.unwrap().path().join("turns/docs.json")).find(|path| path.exists()).unwrap();
    let mut saved: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    saved["ownerStart"] = json!("0".repeat(64));
    fs::write(&manifest, saved.to_string()).unwrap();
    prepare(&JournalGuard, &store, now_ms(), |_| Ok(Some(now_ms()))).unwrap();
    let status = |id: &str| store.record(id).unwrap().unwrap().status;
    assert_eq!((status("docs"), status("src")), (TurnStatus::Complete, TurnStatus::Active));
    assert_eq!(fs::read(f.root.join("docs/a.txt")).unwrap(), b"by the agent");
    store.undo("docs", now_ms()).unwrap();
    assert_eq!(fs::read(f.root.join("docs/a.txt")).unwrap(), b"before");
    assert_eq!(fs::read(f.root.join("src/a.txt")).unwrap(), b"by the agent");
}

#[test]
fn a_live_turn_is_kept_and_undo_waits_for_it() {
    let f = Fixture::new();
    let store = f.store();
    fs::write(f.root.join("a.txt"), b"one").unwrap();
    store.begin_with_owner("run-1", 1, std::process::id()).unwrap();
    fs::write(f.root.join("a.txt"), b"two").unwrap();
    store.finish("run-1", 2).unwrap();
    store.begin_with_owner("run-2", 3, std::process::id()).unwrap();
    let guard = Guard { dead: vec![], stops: Default::default() };
    prepare(&guard, &store, 4, unheard).unwrap();
    let run2 = store.list().unwrap().into_iter().find(|t| t.id == "run-2").unwrap();
    assert_eq!(run2.status, TurnStatus::Active);
    assert_eq!(store.undo("run-1", 5).unwrap_err().code, codevalanche_fs_journal::FsErrorCode::LockBusy);
}

#[test]
fn an_unknown_owner_is_not_claimed_dead() {
    let f = Fixture::new();
    let store = f.store();
    store.begin_with_owner("run-1", 1, u32::MAX).unwrap();
    let guard = Guard { dead: vec![], stops: Default::default() };
    // The owner's death is not claimed; what the journal concludes on its
    // own is the journal's (as Node's `recover` with no dead owners).
    prepare(&guard, &store, 2, unheard).unwrap();
    assert!(guard.stops.get() >= 1);
}

#[test]
fn without_the_run_host_a_read_answers_and_a_mutation_refuses_as_node() {
    let owner = NativeTurnOwner::new(Arc::new(|| None));
    let temp = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("workspaces"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    };
    for dir in [&ctx.storage_root, &ctx.profile_dir, &ctx.home_dir] {
        fs::create_dir_all(dir).unwrap();
    }
    let made = codevalanche_projects::registry::handle(&ctx, "POST", None, &Default::default(), &json!({"name":"Turn fixture"})).unwrap();
    let manifest = codevalanche_projects::registry::get(&ctx, made["workspace"]["id"].as_str().unwrap()).unwrap();
    let error = owner.reserve_recovery(&ctx, &manifest).err().unwrap();
    assert_eq!((error.status, error.code.as_str()), (503, "turn_native_host_unavailable"));
    use codevalanche_agent_runtime::workspace::turns::handle;
    let get = handle(&ctx, &manifest, &owner, "GET", Some("run-1"), None, &Value::Null).unwrap();
    // 1.1.19 (LOT2 0014, as Node): a read only reads, so it needs no recovery
    // reservation and answers without the run host; a mutation still refuses.
    assert_eq!((get.status, get.body.clone()), (200, json!({"ok":true,"turn":null,"needsRestore":false})));
    let summary = handle(&ctx, &manifest, &owner, "GET", Some("run-1"), Some("summary"), &Value::Null).unwrap();
    assert_eq!((summary.status, summary.body), (200, json!({"ok":true,"summary":null,"needsRestore":false})));
    let post = handle(&ctx, &manifest, &owner, "POST", None, None, &json!({"runId":"run-1","action":"undo"})).unwrap();
    assert_eq!((post.status, post.body), (503, json!({"ok":false,"error":"Turn journal is unavailable."})));
}
