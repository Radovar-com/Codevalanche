//! COR-F (execuție 36): the project files a run wrote, for the app's proof.
//!
//! Read from durable data only: the run's own journal of events (the same
//! `changedPaths` the conversation handoff reads, replayed from the store, so
//! a run that ended and is no longer driven still answers) and, when this
//! runtime holds no such run, the file journal's turn for it. A path counts
//! only inside the project folder, compared the Windows way (`\\?\` prefix,
//! separators, letter case), and only when it is a readable project path.

use codevalanche_agent_runtime::runtime::plan_stores::handoff_paths::changed_paths;
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

/// `state`: the run as its journal replays (`None`: no such run here);
/// `journal`: what the file journal saw the run's turn change in `root`.
pub fn files_written(state: Option<&Value>, root: &Path, journal: impl FnOnce() -> Option<Vec<String>>) -> Vec<String> {
    let root = root.to_string_lossy();
    if let Some(state) = state {
        return changed_paths(state, &root);
    }
    let mut seen = HashSet::new();
    journal()
        .into_iter()
        .flatten()
        .map(|path| path.trim().replace('\\', "/"))
        .filter(|path| codevalanche_projects::files::tree::readable(path).is_ok())
        .filter(|path| seen.insert(path.clone()))
        .collect()
}
