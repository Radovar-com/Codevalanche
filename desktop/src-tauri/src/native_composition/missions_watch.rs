//! The Coordinator watching its project's other conversations (Coordinator
//! projects; owner, 9 Nov 2026). A settled run of an ordinary conversation is noted here on the
//! run's own thread (cheap, nothing read); the Missions poll then reads what
//! its turn changed once the turn snapshot closed, keeps the files Git still
//! shows as not committed, and hands it to the engine, which decides without
//! AI whether the Coordinator speaks (`codevalanche_missions::watch`).
use codevalanche_agent_runtime::runtime::git_poll::{self, GitPoll, GitState};
use codevalanche_agent_runtime::runtime::RunScope;
use codevalanche_agent_runtime::workspace::turns::turn_id;
use codevalanche_agent_runtime::AgentContext;
use codevalanche_fs_journal::turn::TurnStore;
use codevalanche_missions::watch::{TurnEnd, WatchedTurn};
use codevalanche_missions::Missions;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// A turn whose snapshot never closes is told without its files after this.
const TURN_CLOSE_WAIT_MS: i64 = 60_000;
/// n10 H3.2: how long one poll waits, in all, for the git reads of the
/// projects whose turns it hands on; a project still reading waits for the
/// next poll, and the others go on.
const POLL_GIT_BUDGET: Duration = Duration::from_millis(500);
/// A turn whose project's git has not answered by then (past the 10 s stop
/// of each command) is told with every changed file, as outside Git.
const GIT_WAIT_MS: i64 = 30_000;
/// How old a project's git read may be when the engine asks whether a file
/// was committed, and how long it waits for a newer one.
const COMMITTED_FRESH: Duration = Duration::from_secs(3);
const COMMITTED_BUDGET: Duration = Duration::from_secs(1);

/// n10 H3.2: the git reads of the Missions poll, one thread per project
/// folder, each command stopped after 10 s; an older answer that arrives
/// after a newer read started is ignored.
fn git_reads() -> &'static GitPoll<Result<GitState, String>> {
    static READS: OnceLock<GitPoll<Result<GitState, String>>> = OnceLock::new();
    READS.get_or_init(|| GitPoll::new(git_poll::status))
}

#[derive(Debug, Clone)]
pub struct SettledTurn {
    pub workspace_id: String,
    pub conversation_id: String,
    pub run_id: String,
    /// Where the run host keeps its turn snapshots.
    pub state_base: PathBuf,
    pub workspace_root: PathBuf,
    /// The run worked in the project folder itself (not its own checkout),
    /// so its files are the ones other conversations change too.
    pub same_checkout: bool,
    pub end: TurnEnd,
    pub answer: String,
    pub settled_at_ms: i64,
}

fn settled() -> &'static Mutex<Vec<SettledTurn>> {
    static SETTLED: Mutex<Vec<SettledTurn>> = Mutex::new(Vec::new());
    &SETTLED
}

/// A run ended (the plan's `persist_result`). Notes it for the poll when the
/// Coordinator watches; Missions' own runs report through their wake.
pub fn turn_settled(ctx: &AgentContext, scope: &RunScope, run_id: &str, end: TurnEnd, answer: &str) {
    if super::missions::engine().is_none() || super::missions::is_coordinator(scope) || run_id.starts_with(super::missions::MISSIONS_RUN) {
        return;
    }
    let snapshot = super::agents_owners_host::bound_host().ok().and_then(|host| host.snapshot_root(ctx, scope, run_id).ok());
    let same_checkout = snapshot.as_deref().is_none_or(|root| same_folder(root, &scope.workspace_root));
    note(SettledTurn {
        workspace_id: scope.workspace_id.clone(),
        conversation_id: scope.conversation_id.clone(),
        run_id: run_id.to_owned(),
        state_base: ctx.projects.profile_dir.clone(),
        workspace_root: scope.workspace_root.clone(),
        same_checkout,
        end,
        answer: answer.to_owned(),
        settled_at_ms: super::missions::now_ms(),
    });
}

pub fn note(turn: SettledTurn) {
    let mut queue = settled().lock().unwrap_or_else(|p| p.into_inner());
    if queue.iter().any(|t| t.run_id == turn.run_id) {
        return;
    }
    // n10 A3 (K8.6): no cap; a turn waits here only until its snapshot
    // closes (at most `TURN_CLOSE_WAIT_MS`), then the store keeps it.
    queue.push(turn);
    drop(queue);
    super::missions::wake_poll();
}

pub fn has_pending() -> bool {
    !settled().lock().unwrap_or_else(|p| p.into_inner()).is_empty()
}

fn same_folder(a: &Path, b: &Path) -> bool {
    a == b || matches!((dunce::canonicalize(a), dunce::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// The files a closed turn changed, relative to the project folder with `/`;
/// `None` while its snapshot is not closed yet.
fn turn_files(turn: &SettledTurn) -> Option<Vec<String>> {
    let store = TurnStore::open(&turn.workspace_root, &turn.state_base).ok()?;
    let changes = store.change_contents(&turn_id(&turn.run_id), 0).ok()?;
    Some(changes.into_iter().map(|c| c.change.path.to_string_lossy().replace('\\', "/")).collect())
}

/// The files Git shows as changed and not committed, relative to the read
/// folder; `None` when the folder is not a Git checkout (or Git failed).
fn uncommitted(read: &Result<GitState, String>) -> Option<BTreeSet<String>> {
    let state = read.as_ref().ok()?;
    Some(
        super::agents_owners_write_safety::parse_porcelain_z(&state.porcelain)
            .into_iter()
            .filter_map(|(_, path)| path.strip_prefix(state.prefix.as_str()).map(str::to_owned))
            .collect(),
    )
}

/// The changed files another conversation could clash with: the ones still
/// not committed (all of them outside Git).
pub fn still_uncommitted(changed: Vec<String>, dirty: Option<&BTreeSet<String>>) -> Vec<String> {
    match dirty {
        Some(dirty) => changed.into_iter().filter(|file| dirty.contains(file)).collect(),
        None => changed,
    }
}

/// Whether `path` (relative to `root`) was committed at or after `since_ms`.
/// n10 H3.2: answered from the project's git read (at most `COMMITTED_FRESH`
/// old, waited for at most `COMMITTED_BUDGET`), never by a git command on the
/// poll's thread. Unknown (no read yet, Git failed, or a time before the
/// read's one-day window) is "not committed", as a failed `git log` was.
pub fn committed_since(root: &Path, path: &str, since_ms: i64) -> bool {
    git_reads()
        .fresh(root, COMMITTED_FRESH, COMMITTED_BUDGET)
        .and_then(|reading| reading.value.ok())
        .and_then(|state| state.committed_since(path, since_ms))
        .unwrap_or(false)
}

/// The poll's step: hands each settled turn whose snapshot closed (or that
/// waited long enough) to the engine's store (n10 A3, K8.6); the engine's
/// poll reads it from there, so a restart or a busy Coordinator loses none.
/// A turn the store could not take (its project or the write failed) goes
/// back in the queue for the next poll, never dropped (RV1 N4). Never fails
/// the poll.
pub fn drain(engine: &Missions, title_of: &dyn Fn(&codevalanche_missions::Project, &str) -> Option<String>) {
    drain_with(engine, title_of, &|ws, run, turn| engine.record_settled_run(ws, run, turn))
}

type Record<'a> = dyn Fn(&str, &str, WatchedTurn) -> codevalanche_missions::MissionsResult<()> + 'a;

fn drain_with(engine: &Missions, title_of: &dyn Fn(&codevalanche_missions::Project, &str) -> Option<String>, record: &Record) {
    let now = super::missions::now_ms();
    let ready: Vec<(SettledTurn, Option<Vec<String>>)> = {
        let mut queue = settled().lock().unwrap_or_else(|p| p.into_inner());
        if queue.is_empty() {
            return;
        }
        let mut ready = vec![];
        let mut waiting = vec![];
        for turn in queue.drain(..) {
            let files = if turn.same_checkout { turn_files(&turn) } else { Some(vec![]) };
            if files.is_some() || now - turn.settled_at_ms >= TURN_CLOSE_WAIT_MS {
                ready.push((turn, files));
            } else {
                waiting.push(turn);
            }
        }
        *queue = waiting;
        ready
    };
    // n10 H3.2: one git read per project, all at once, off this thread.
    let roots: Vec<PathBuf> = {
        let mut roots: Vec<PathBuf> = ready
            .iter()
            .filter(|(_, files)| files.as_ref().is_some_and(|f| !f.is_empty()))
            .map(|(turn, _)| turn.workspace_root.clone())
            .collect();
        roots.sort();
        roots.dedup();
        roots
    };
    let reads = if roots.is_empty() { vec![] } else { git_reads().read_all(&roots, POLL_GIT_BUDGET) };
    let mut retry = vec![];
    for (turn, files) in ready {
        let project = match engine.store.project(&turn.workspace_id) {
            Ok(Some(project)) => project,
            // The project is gone: nothing will read this turn.
            Ok(None) => continue,
            Err(_) => {
                retry.push(turn);
                continue;
            }
        };
        let changed = files.unwrap_or_default();
        let changed = if changed.is_empty() {
            changed
        } else {
            match reads.iter().find(|(root, _)| *root == turn.workspace_root).and_then(|(_, read)| read.as_ref()) {
                Some(read) => still_uncommitted(changed, uncommitted(&read.value).as_ref()),
                // Its project's git still reads: the next poll asks again.
                None if now - turn.settled_at_ms < GIT_WAIT_MS => {
                    retry.push(turn);
                    continue;
                }
                None => changed,
            }
        };
        let title = title_of(&project, &turn.conversation_id).unwrap_or_else(|| "Conversation".to_owned());
        // n10 A1: the run's turn ends in the ledger (K1.2) and only an owner's turn is "the owner wrote" (K1.5),
        // when the engine reads it from the store.
        let watched = WatchedTurn { conversation_id: turn.conversation_id.clone(), title, end: turn.end.clone(), answer: turn.answer.clone(), changed_files: changed };
        if let Err(error) = record(&turn.workspace_id, &turn.run_id, watched) {
            crate::logging::boot_event("native.missions-v2.settled", "record_failed", Some(serde_json::json!({"errorCode": error.code})));
            retry.push(turn);
        }
    }
    if !retry.is_empty() {
        settled().lock().unwrap_or_else(|p| p.into_inner()).extend(retry);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RV1 N4: a settled turn the store could not take waits for the next
    /// poll; once the store takes it, it leaves the queue.
    #[test]
    fn n10_a3v2_a_settled_turn_the_store_could_not_take_is_kept_for_the_next_poll() {
        use codevalanche_missions::{model::NewProject, MissionsError, MissionsStore};
        let dir = tempfile::tempdir().unwrap();
        let (db, _) = codevalanche_store::Store::open(dir.path().join("missions.db"), Default::default()).unwrap();
        let store = MissionsStore::new(std::sync::Arc::new(db));
        let ws = "ws-n10-a3v2-n4";
        store
            .ensure_project(NewProject { workspace_id: ws.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_c".into(), model_id: None, settings: Default::default(), migrated_from: None })
            .unwrap();
        struct Quiet;
        impl codevalanche_missions::Ports for Quiet {
            fn now_ms(&self) -> i64 { 1 }
            fn create_conversation(&self, _: &codevalanche_missions::Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
            fn create_worktree(&self, _: &codevalanche_missions::Project, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
            fn start_run(&self, _: &codevalanche_missions::Project, _: &codevalanche_missions::RunStart) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
            fn observe(&self, _: &str) -> Option<codevalanche_missions::Observation> { None }
            fn steer(&self, _: &str, _: &str) -> bool { false }
            fn cancel(&self, _: &str) {}
            fn post(&self, _: &codevalanche_missions::Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<()> { Ok(()) }
            fn append_memory(&self, _: &codevalanche_missions::Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        }
        let engine = Missions::new(store, std::sync::Arc::new(Quiet));
        let run = "run-n10-a3v2-n4";
        let in_queue = || settled().lock().unwrap().iter().filter(|t| t.run_id == run).count();
        settled().lock().unwrap().push(SettledTurn {
            workspace_id: ws.into(),
            conversation_id: "cwc_a".into(),
            run_id: run.into(),
            state_base: dir.path().into(),
            workspace_root: dir.path().into(),
            same_checkout: false,
            end: TurnEnd::Finished,
            answer: "done".into(),
            settled_at_ms: 0,
        });
        drain_with(&engine, &|_, _| None, &|_, _, _| Err(MissionsError::conflict("test_write_failed", "the store refused the write")));
        assert_eq!(in_queue(), 1, "kept for the next poll");
        drain_with(&engine, &|_, _| None, &|ws, run, turn| engine.record_settled_run(ws, run, turn));
        assert_eq!(in_queue(), 0, "taken once the store took it");
        assert_eq!(engine.store.queued_settled_runs(ws).unwrap().len(), 1, "and it waits in the store");
    }

    #[test]
    fn only_files_git_still_shows_as_changed_can_clash_and_outside_git_all_can() {
        let dirty: BTreeSet<String> = ["src/pay.rs".to_owned()].into();
        let changed = vec!["src/pay.rs".to_owned(), "src/done.rs".to_owned()];
        assert_eq!(still_uncommitted(changed.clone(), Some(&dirty)), ["src/pay.rs"]);
        assert_eq!(still_uncommitted(changed.clone(), None), changed);
    }

    #[test]
    fn a_file_committed_after_a_change_is_no_longer_that_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let git = |args: &[&str]| codevalanche_projects::git::run(root, args).unwrap();
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "T"]);
        std::fs::write(root.join("pay.rs"), "fn pay() {}").unwrap();
        std::fs::write(root.join("cart.rs"), "fn cart() {}").unwrap();
        let before = super::super::missions::now_ms() - 5_000;
        git(&["add", "pay.rs"]);
        git(&["-c", "commit.gpgsign=false", "commit", "-q", "-m", "pay"]);
        assert!(committed_since(root, "pay.rs", before));
        assert!(!committed_since(root, "pay.rs", super::super::missions::now_ms() + 60_000));
        assert!(!committed_since(root, "cart.rs", before), "never committed");
        let dirty = uncommitted(&git_poll::status(root)).unwrap();
        assert!(dirty.contains("cart.rs") && !dirty.contains("pay.rs"), "{dirty:?}");
        assert!(uncommitted(&git_poll::status(&tempfile::tempdir().unwrap().path().join("none"))).is_none());
    }
}
