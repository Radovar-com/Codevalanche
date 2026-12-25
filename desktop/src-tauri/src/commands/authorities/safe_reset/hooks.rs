//! What the shell runs around an apply: what it stops before, and how the app
//! closes after a completed one.
use crate::native_composition::{agents, agents_owners_host, browser_announcements};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    time::Duration,
};

/// How long a completed reset's report stays on screen before the app closes,
/// and how long one does that stopped midway: it has something to be read.
const REPORT_HOLD: Duration = Duration::from_secs(3);
const STOPPED_REPORT_HOLD: Duration = Duration::from_secs(10);

/// Runs before an apply: stops the agents and lets none start. A failure here
/// refuses the apply, because deleting state out from under live processes is
/// how a reset becomes a corruption.
pub type ShutdownHook = Arc<dyn Fn() -> Result<(), ShutdownRefused> + Send + Sync>;
/// Runs after an apply that deleted something, with its report (`null` when the
/// host gave none). In the product this quits the app.
pub type AppliedHook = Arc<dyn Fn(&Value) + Send + Sync>;
/// Runs after an apply that deleted nothing. In the product agents may start again.
pub type RefusedHook = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShutdownRefused;

pub fn no_shutdown_hook() -> ShutdownHook {
    Arc::new(|| Ok(()))
}

pub fn no_applied_hook() -> AppliedHook {
    Arc::new(|_report: &Value| {})
}

pub fn no_refused_hook() -> RefusedHook {
    Arc::new(|| {})
}

/// The folders of the last list the person was shown, under its plan id. The id
/// does not say when another folder took the place of one that the next start
/// deletes, so the confirmation carries what was shown.
#[derive(Default)]
pub(super) struct ShownPlan(Mutex<Option<(Value, Vec<Value>)>>);

impl ShownPlan {
    pub(super) fn remember(&self, preview: Value) -> Value {
        if let Some(targets) = preview["plan"]["targets"].as_array() {
            let folders = targets.iter().filter(|target| target["kind"] == "directory");
            let folders = folders.map(|target| json!({ "path": target["path"], "fingerprint": target["fingerprint"] })).collect();
            *self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((preview["plan"]["planId"].clone(), folders));
        }
        preview
    }

    pub(super) fn with_folders(&self, mut wire: Value) -> Value {
        let shown = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, folders)) = shown.as_ref().filter(|(plan, _)| wire["confirmedPlanId"] == *plan) {
            wire["shownFolders"] = json!(folders);
        }
        wire
    }
}

/// The agents' journal is deleted first, and moves away in one step, so its
/// absence tells of a reset that got further than its report says.
pub(super) fn journal_in(state_root: &Path) -> bool {
    state_root.join("agent-events-v2").exists()
}

/// Whether some of the app's data is gone after an apply, or nobody can tell.
/// The app must close then: what runs on would run without its journal.
pub(super) fn deleted_something(answer: &Value, journal_before: bool, journal_after: bool) -> bool {
    let report = &answer["report"];
    report["completed"] == true
        || report["removed"].as_array().is_some_and(|paths| !paths.is_empty())
        || [super::HOST_TIMEOUT, super::HOST_RESPONSE_INVALID].iter().any(|code| answer["error"] == *code)
        || (journal_before && !journal_after)
}

/// Set once a reset deleted the app's data: what the close would still save
/// has no place any more.
static DATA_IS_GONE: AtomicBool = AtomicBool::new(false);

/// The close waits for the last writes to be saved, and does not close when
/// they cannot be. After a reset they cannot be, and there is nothing to lose.
pub fn unless_reset(save: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    saved_or_reset(save(), DATA_IS_GONE.load(Ordering::SeqCst))
}
pub(super) fn saved_or_reset(saved: Result<(), String>, data_is_gone: bool) -> Result<(), String> {
    if data_is_gone { Ok(()) } else { saved }
}

/// Closes the app once the report could be read: what still runs holds the
/// settings and conversations that are gone. The answer carrying the report is
/// not held up.
pub fn close_after_report(exit: Arc<dyn Fn() + Send + Sync>, finished: Duration, stopped: Duration) -> AppliedHook {
    Arc::new(move |report: &Value| {
        let hold = if report["completed"] == true { finished } else { stopped };
        let exit = exit.clone();
        std::thread::spawn(move || {
            std::thread::sleep(hold);
            exit();
        });
    })
}

/// `close_after_report` as the product runs it.
fn close_the_app(exit: Arc<dyn Fn() + Send + Sync>) -> AppliedHook {
    let close = close_after_report(exit, REPORT_HOLD, STOPPED_REPORT_HOLD);
    Arc::new(move |report: &Value| {
        DATA_IS_GONE.store(true, Ordering::SeqCst);
        close(report);
    })
}

/// After a reset that deleted nothing: the app goes on as before it.
fn work_again() {
    browser_announcements::watch_folders();
    agents_owners_host::hold_new_runs(false);
}

/// Ends a reset the app was closed or stopped in the middle of. What it takes
/// away can be large, so it is deleted beside the start.
pub fn finish_at_start(state_root: &Path) {
    if let Some(finished) = codevalanche_safe_reset::finish_at_start(state_root) {
        crate::logging::info("safe reset ended at start", Some(serde_json::json!({ "removed": finished.removed, "kept": finished.kept })));
    }
    let state_root = state_root.to_path_buf();
    let _ = std::thread::Builder::new().name("safe-reset-leftovers".into()).spawn(move || {
        if codevalanche_safe_reset::delete_taken_away(&state_root).is_err() {
            crate::logging::warn("safe reset leftovers stay until the next start", None);
        }
    });
}

/// For the Studio window, ahead of every other script: what a finished reset
/// has to delete where only the page can. Empty when there was no reset.
pub fn window_script(state_root: &Path) -> String {
    codevalanche_safe_reset::window_reset_id(state_root)
        .map(|id| {
            let kept = serde_json::json!(codevalanche_safe_reset::window_reset_kept(state_root)).to_string();
            format!("{}\n;", include_str!("clear_window.js").replace("__RESET__", &id).replace("__KEPT__", &kept))
        })
        .unwrap_or_default()
}

impl super::SafeResetConfig {
    /// What the product runs around an apply: while it deletes no agent works
    /// and the app watches no folder. Both go on when nothing was deleted, and
    /// the app closes else.
    pub fn around_the_agents(home_dir: Option<PathBuf>, exit: Arc<dyn Fn() + Send + Sync>, roots: super::SafeResetRoots) -> Self {
        let projects = codevalanche_projects::ProjectsContext {
            storage_root: roots.workspace_storage_root.clone(),
            profile_dir: roots.state_root.clone(),
            home_dir: home_dir.unwrap_or_default(),
            // Each agent is stopped as the account that started it.
            tenant_id: String::new(),
            owner_id: String::new(),
            now: String::new(),
            authorization: None,
        };
        Self {
            before_apply: Arc::new(move || {
                let refused = |reason: String| {
                    crate::logging::warn("safe reset refused before any deletion", Some(serde_json::json!({ "reason": reason })));
                    ShutdownRefused
                };
                agents::stop_every_run_for_reset(projects.clone()).map_err(refused)?;
                if !browser_announcements::let_folders_go() {
                    work_again();
                    return Err(refused("folders_still_watched".into()));
                }
                Ok(())
            }),
            on_applied: close_the_app(exit),
            on_refused: Arc::new(work_again),
            ..Self::unavailable(roots)
        }
    }
}
