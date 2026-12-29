//! What the host prints and the shell reads: one definition for both ends.
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub struct PreviewEnvelope<Plan> {
    pub ok: bool,
    pub plan: Plan,
}

#[derive(Deserialize, Serialize)]
pub struct AppliedEnvelope<Report> {
    pub ok: bool,
    pub report: Report,
}

#[derive(Deserialize, Serialize)]
pub struct RefusedEnvelope<Code> {
    pub ok: bool,
    pub code: Code,
}

// The reasons Settings explains in the person's language.
pub(crate) const REMOVED: &str = "removed";
pub(crate) const PROJECT_ROOT_PRESERVED: &str = "registered_project_root_preserved";
pub(crate) const PROJECT_NOT_SELECTED: &str = "project_not_selected";
pub(crate) const PROTECTED_COMMSUITE_PATH: &str = "protected_commsuite_path";
pub(crate) const WINDOW_STORAGE_PRESERVED: &str = "window_storage_preserved";
