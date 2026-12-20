//! L6a: the project domain of the whole-log validation
//! (`codevalancheAgentEventLogValidation.ts`, `cursor.domain === "project"`).
//! A stream whose first event is `project.created`/`project.transition` is a
//! Projects control stream: only the control rules apply to it, never the run
//! rules, exactly as in Node. The rules live in `codevalanche-projects-lead`.
use codevalanche_projects_lead::{canonical, control};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Clone, Default)]
pub(crate) struct ProjectDomain {
    cursor: Option<control::Cursor>,
    operations: HashSet<String>,
}
impl ProjectDomain {
    pub(crate) fn snapshot_value(&self) -> Value {
        serde_json::json!({
            "cursor": self.cursor.map(|c| serde_json::json!([c.revision, c.controller_term])),
            "operations": self.operations,
        })
    }
    pub(crate) fn from_snapshot(value: &Value) -> Option<Self> {
        let cursor = match value.get("cursor")? {
            Value::Null => None,
            v => {
                let pair: [f64; 2] = serde_json::from_value(v.clone()).ok()?;
                if pair
                    .iter()
                    .any(|n| !n.is_finite() || *n < 0.0 || n.fract() != 0.0)
                {
                    return None;
                }
                Some(control::Cursor {
                    revision: pair[0],
                    controller_term: pair[1],
                })
            }
        };
        Some(Self {
            cursor,
            operations: serde_json::from_value(value.get("operations")?.clone()).ok()?,
        })
    }
    pub(crate) fn advance(&mut self, event: &Value) -> Vec<String> {
        let (errors, accepted) =
            control::validate_event(event, self.cursor, |id| self.operations.contains(id));
        if let Some(accepted) = accepted {
            self.cursor = Some(accepted.cursor);
            self.operations.insert(accepted.operation_id);
        }
        errors
    }
}
pub(crate) fn is_project_event(event: &Value) -> bool {
    canonical::is_control_kind(event["kind"].as_str().unwrap_or(""))
}
/// A native stream that holds a control event or wears a control stream id.
pub(crate) fn touches_project_domain(event: &Value) -> bool {
    is_project_event(event)
        || event["runId"]
            .as_str()
            .is_some_and(|id| id.starts_with(canonical::PROJECT_CONTROL_STREAM_PREFIX))
}
/// The streams the journal keeps for Projects (`project-control:<sha256>`).
pub fn is_project_stream(run_id: &str) -> bool {
    canonical::is_control_stream_id(run_id)
}
