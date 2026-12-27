//! Read-only conversation projections. Runtime evidence comes from its native owner.
mod entries;
mod forks;
mod handoff;
#[cfg(test)]
mod accepted_turn_tests;
#[cfg(test)]
mod internal_row_tests;
mod reports;
pub(crate) mod slice_witness;
use crate::imports::raw::Json;
use crate::{Context, Result};
pub use entries::{assemble, Entry, Origin};
pub use forks::{fork, fork_raw};
pub(crate) use handoff::HandoffEntry;
pub use handoff::{handoff, route_code as handoff_route_code, HandoffSource};
pub use reports::{report, slice, window, PageRequest, Report, ReportOptions, SliceAnswer, Window};
pub(crate) use reports::{report_with_send_prompts, slice_with_send_prompts};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawLegacySources {
    pub activity: Json,
    pub agent_loops: Json,
    pub assistant_history: Json,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ActivitySource {
    pub entries: Vec<Value>,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AgentLoopSource {
    pub runs: Vec<Value>,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AssistantSource {
    pub turns: Vec<Value>,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSnapshot {
    pub activity: ActivitySource,
    pub agent_loops: AgentLoopSource,
    pub assistant_history: AssistantSource,
    pub readiness: Option<Value>,
    pub canonical_evidence: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_canonical_evidence: Option<crate::imports::raw::Json>,
    /// Preferred transcript data. The Value fields remain compatibility views;
    /// they must not supply rendered text, identifiers, or path metadata when
    /// this lossless source is present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_legacy: Option<RawLegacySources>,
}
impl SourceSnapshot {
    pub fn legacy_agent_loop_runs(&self) -> Vec<Json> {
        self.raw_legacy
            .as_ref()
            .map(|raw| raw.agent_loops.get("runs").array().to_vec())
            .unwrap_or_else(|| self.agent_loops.runs.iter().map(raw_value).collect())
    }
}
pub(crate) fn raw_value(value: &Value) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Bool(v) => Json::Bool(*v),
        Value::Number(v) => Json::Number(v.as_f64().unwrap()),
        Value::String(v) => Json::String(v.as_str().into()),
        Value::Array(v) => Json::Array(v.iter().map(raw_value).collect()),
        Value::Object(v) => Json::Object(
            v.iter()
                .map(|(k, v)| (k.as_str().into(), raw_value(v)))
                .collect(),
        ),
    }
}
pub struct HandoffScope<'a> {
    pub tenant_id: &'a str,
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub workspace_root: &'a Path,
    pub run_id: &'a str,
}
#[derive(Debug, Clone)]
pub struct HandoffRun {
    pub verified: bool,
    pub clean: bool,
    pub tenant_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub root_ref: String,
    pub status: String,
    pub execution_context: Option<Value>,
}
/// Native read boundary for verified canonical acceptance and retained runtime ledgers.
/// Neither method starts, cancels, adopts, or otherwise executes an agent.
pub trait ProjectionOwner: Send + Sync {
    /// Only the disk-backed owner can account for every slice dependency.
    fn supports_slice_witness(&self) -> bool { false }
    fn sources(
        &self,
        ctx: &Context,
        workspace_id: &str,
        conversation_id: &str,
    ) -> Result<SourceSnapshot>;
    fn sources_for_report(
        &self,
        ctx: &Context,
        workspace_id: &str,
        conversation_id: &str,
        _include_readiness: bool,
    ) -> Result<SourceSnapshot> {
        self.sources(ctx, workspace_id, conversation_id)
    }
    fn handoff_run(&self, scope: &HandoffScope<'_>) -> Result<HandoffRun>;
}
pub(crate) fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn array(v: &Value, key: &str) -> Vec<Value> {
    v.get(key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}
pub(crate) fn visible_path(path: &str) -> bool {
    !path.is_empty()
        && path.encode_utf16().count() <= 240
        && !path.starts_with(['/', '\\'])
        && !codevalanche_projects::fs::climbs(path)
        && !path.chars().any(|c| c < '\u{20}' || "<>:\"|?*".contains(c))
        && !codevalanche_projects::files::is_protected_path(path)
}

#[test]
fn a_changed_file_with_dots_in_its_name_is_named_and_a_climb_is_not() {
    for path in ["app/page.tsx", "app/[...slug]/page.tsx", "notes..old.md"] {
        assert!(visible_path(path), "{path}");
    }
    for path in ["..", "../x", "a/../b", "a\\..\\b", "a/..", "a/.. /b", "a/.../b"] {
        assert!(!visible_path(path), "{path}");
    }
}
