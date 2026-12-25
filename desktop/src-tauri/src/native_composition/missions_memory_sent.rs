//! Which session already has the project memory, and app writes of it (split out of `missions.rs`).

use std::path::Path;

use codevalanche_missions::{MissionsResult, Project};
use serde_json::{json, Value};

use super::ShellPorts;

impl ShellPorts {
    /// F08: an app write of the memory, looked at before and after: a folder that moved is
    /// compared as it came, and the app's own change is never taken for a difference.
    pub(crate) fn memory_seen<T>(&self, project: &Project, base: &Path, root: &Path, write: impl FnOnce() -> MissionsResult<T>) -> MissionsResult<T> {
        use codevalanche_missions::memory::seen::look_again;
        look_again(&self.base.profile_dir, &project.workspace_id, root, base);
        let written = write();
        look_again(&self.base.profile_dir, &project.workspace_id, root, base);
        written
    }
}

/// What a provider session belongs to: one is never resumed by another
/// program, account or model.
pub(super) fn session_of(input: &Value) -> String {
    let choice = &input["modelChoice"];
    json!([choice["harnessId"], choice["driverId"], choice["connectionId"], input["selectedModelId"]]).to_string()
}

/// The run's program answered, so its turn began and read its message.
pub(super) fn provider_spoke(events: &[Value]) -> bool {
    events.iter().any(|event| event["kind"] == "tool.stdout")
}
