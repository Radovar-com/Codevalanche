//! n10-G2b: an agent's zone in the shell. The engine gives each run its zone
//! (`RunStart::zone`); the run host opens the run's turn in the journal on
//! that zone only (`update_fn3`), so agents in other zones of the same folder
//! keep turns of their own. It is never a barrier: the CLI writes where it
//! writes, and a turn that cannot be opened is a run without one, never a
//! refused run (native rule).
//!
//! Also the engine's two journal ports: what a closed turn changed in and
//! outside its zone, and putting one file back as it was before a turn.
use codevalanche_agent_runtime::workspace::turns::turn_id;
use codevalanche_fs_journal::turn::{PathRestore, TurnStatus, TurnStore};
use codevalanche_missions::engine::{FileRestore, TurnFiles};
use codevalanche_missions::{MissionsError, MissionsResult};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Runs whose zone is remembered at once; the oldest goes first. A run's turn
/// opens right after its start, so only the newest matter.
const KEPT: usize = 256;

fn zones() -> &'static Mutex<VecDeque<(String, Vec<PathBuf>)>> {
    static ZONES: Mutex<VecDeque<(String, Vec<PathBuf>)>> = Mutex::new(VecDeque::new());
    &ZONES
}

/// The run `run_id` works in `zone` (relative paths; empty is the whole folder).
pub fn remember(run_id: &str, zone: &[String]) {
    let mut kept = zones().lock().unwrap_or_else(|p| p.into_inner());
    kept.retain(|(run, _)| run != run_id);
    if zone.is_empty() {
        return;
    }
    kept.push_back((run_id.to_owned(), zone.iter().map(PathBuf::from).collect()));
    while kept.len() > KEPT {
        kept.pop_front();
    }
}

/// The zone of `run_id`'s turn; empty (the whole folder) when none was given.
pub fn zone_for(run_id: &str) -> Vec<PathBuf> {
    zones()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .find(|(run, _)| run == run_id)
        .map(|(_, zone)| zone.clone())
        .unwrap_or_default()
}

fn shown(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// What the journal saw `run_id`'s turn change in `root`; `None` when the
/// journal has no turn for that run.
pub fn turn_files(root: &Path, state_base: &Path, run_id: &str) -> Option<TurnFiles> {
    let store = TurnStore::open(root, state_base).ok()?;
    let id = turn_id(run_id);
    let record = store.list().ok()?.into_iter().find(|turn| turn.id == id)?;
    Some(TurnFiles {
        finished: record.status != TurnStatus::Active,
        scoped: !record.scope.is_empty(),
        inside: record.changes.iter().map(|change| shown(&change.path)).collect(),
        outside: record.outside_changes.iter().map(|path| shown(path)).collect(),
    })
}

/// Puts `path` back as it was before `run_id`'s turn, as a journal turn of
/// its own (named from `<turn>-restore-<now>`), whose Undo brings the file back.
pub fn restore_file(root: &Path, state_base: &Path, run_id: &str, path: &str, now_ms: i64) -> MissionsResult<FileRestore> {
    let failed = |code: &str| {
        MissionsError::new(409, "missions_restore_failed", format!("The file could not be put back now ({code}). Nothing was changed; try again in a moment."))
    };
    let store = TurnStore::open(root, state_base).map_err(|error| failed(error.code.as_str()))?;
    let id = turn_id(run_id);
    // A turn id the turns route addresses as it is (the chat row's Undo).
    let undo = turn_id(&format!("{id}-restore-{now_ms}"));
    match store.restore_path(&id, &undo, Path::new(path), now_ms) {
        Ok(PathRestore::Restored(_)) => Ok(FileRestore::Restored { undo }),
        Ok(PathRestore::ChangedSince) => Ok(FileRestore::ChangedSince),
        Ok(PathRestore::NoSnapshot) => Ok(FileRestore::NoSnapshot),
        Err(error) if error.code == codevalanche_fs_journal::FsErrorCode::LockBusy => Err(MissionsError::new(
            409,
            "missions_restore_busy",
            format!("An agent is working on {path} right now. Put it back when its turn has ended."),
        )),
        Err(error) if error.code == codevalanche_fs_journal::FsErrorCode::WrongKind => Err(MissionsError::invalid(
            "missions_tool_invalid",
            format!("{path} is a folder; give one file."),
        )),
        Err(error) => Err(failed(error.code.as_str())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn n10_g2b_host_zone_is_kept_per_run_and_bounded() {
        remember("run_zone_a", &["docs".into()]);
        remember("run_zone_b", &[]);
        assert_eq!(zone_for("run_zone_a"), vec![PathBuf::from("docs")]);
        assert!(zone_for("run_zone_b").is_empty(), "no zone: the whole folder");
        for i in 0..KEPT + 1 {
            remember(&format!("run_fill_{i}"), &["src".into()]);
        }
        assert!(zone_for("run_zone_a").is_empty(), "the oldest went");
        assert_eq!(zone_for(&format!("run_fill_{KEPT}")), vec![PathBuf::from("src")]);
    }

    #[test]
    fn n10_g2b_host_turn_files_and_restore_by_run() {
        let dir = tempfile::tempdir().unwrap();
        let (root, state) = (dir.path().join("root"), dir.path().join("state"));
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("docs/a.md"), "v1\n").unwrap();
        std::fs::write(root.join("b.txt"), "b1\n").unwrap();
        let store = TurnStore::open(&root, &state).unwrap();
        let run = "run_host_g2b";
        store.begin_scoped(&turn_id(run), 1, std::process::id(), &[PathBuf::from("docs")]).unwrap();
        std::fs::write(root.join("docs/a.md"), "v2\n").unwrap();
        std::fs::write(root.join("b.txt"), "b2\n").unwrap();
        assert_eq!(turn_files(&root, &state, run).unwrap().finished, false, "still open");
        store.finish(&turn_id(run), 2).unwrap();
        let files = turn_files(&root, &state, run).unwrap();
        assert_eq!((files.finished, files.scoped), (true, true));
        assert_eq!(files.inside, vec!["docs/a.md".to_owned()]);
        assert_eq!(files.outside, vec!["b.txt".to_owned()]);
        assert!(turn_files(&root, &state, "run_unknown").is_none());
        let FileRestore::Restored { undo } = restore_file(&root, &state, run, "docs/a.md", 3).unwrap() else { panic!("restored") };
        assert_eq!(std::fs::read_to_string(root.join("docs/a.md")).unwrap(), "v1\n");
        assert_eq!(restore_file(&root, &state, run, "b.txt", 4).unwrap(), FileRestore::NoSnapshot, "outside its zone");
        store.undo(&undo, 5).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("docs/a.md")).unwrap(), "v2\n");
        std::fs::write(root.join("docs/a.md"), "v3 by the owner\n").unwrap();
        assert_eq!(restore_file(&root, &state, run, "docs/a.md", 6).unwrap(), FileRestore::ChangedSince);
    }

    /// n11696 (Maintainer's re-grade on 1.1.69.5, agent "V5 scrie fișier pentru
    /// Undo"): an agent with its own copy wrote a NEW file there. Its turn's
    /// journal lives in that copy, so Undo of the file opens the copy and
    /// removes the file (before the turn it did not exist). Opened on the
    /// project folder instead, as before, it answered "no copy from before".
    #[test]
    fn n11696_undo_of_a_new_file_in_the_agents_own_copy_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let (project, copy, state) = (dir.path().join("project"), dir.path().join("copy"), dir.path().join("state"));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&copy).unwrap();
        std::fs::write(copy.join("README.md"), "kept\n").unwrap();
        let store = TurnStore::open(&copy, &state).unwrap();
        let run = "run_n11696_undo_new_file";
        store.begin_with_owner(&turn_id(run), 1, std::process::id()).unwrap();
        std::fs::write(copy.join("undo-proba.txt"), "scris de agent\n").unwrap();
        store.finish(&turn_id(run), 2).unwrap();
        assert_eq!(restore_file(&project, &state, run, "undo-proba.txt", 3).unwrap(), FileRestore::NoSnapshot,
            "the project folder holds no journal of a turn made in the agent's copy (the defect's path)");
        let FileRestore::Restored { .. } = restore_file(&copy, &state, run, "undo-proba.txt", 4).unwrap() else { panic!("restored from the agent's copy") };
        assert!(!copy.join("undo-proba.txt").exists(), "a file new in the turn is removed by its Undo");
        assert_eq!(std::fs::read_to_string(copy.join("README.md")).unwrap(), "kept\n", "nothing else changes");
    }
}
