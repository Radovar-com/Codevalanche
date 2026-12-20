//! Native transcript readers. Runtime verification and readiness remain owner callbacks.
use crate::{
    canonical_turns,
    imports::raw::Json,
    messages,
    projection::{
        raw_value, ActivitySource, AgentLoopSource, AssistantSource, HandoffRun, HandoffScope,
        ProjectionOwner, RawLegacySources, SourceSnapshot,
    },
    Context, Error, Result,
};
use codevalanche_conversation_import::JsString;
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path, sync::Arc};
#[path = "projection_sources_shadow.rs"]
mod shadow;
pub(crate) use shadow::view as scalar_view;
impl std::ops::Index<&str> for Json {
    type Output = Json;
    fn index(&self, key: &str) -> &Json {
        self.get(key)
    }
}
impl std::ops::IndexMut<&str> for Json {
    fn index_mut(&mut self, key: &str) -> &mut Json {
        if matches!(self, Json::Null) {
            *self = Json::Object(Default::default());
        }
        match self {
            Json::Object(map) => map.entry(key.into()).or_default(),
            _ => panic!("captured history object"),
        }
    }
}

pub trait ReadinessOwner: Send + Sync {
    fn readiness(&self, ctx: &Context, workspace_id: &str) -> Result<Value>;
}
pub trait HandoffOwner: Send + Sync {
    fn handoff_run(&self, scope: &HandoffScope<'_>) -> Result<HandoffRun>;
}

pub struct NativeConversationSources {
    readiness: Option<Arc<dyn ReadinessOwner>>,
    handoff: Option<Arc<dyn HandoffOwner>>,
}
impl NativeConversationSources {
    pub fn new(
        readiness: Option<Arc<dyn ReadinessOwner>>,
        handoff: Option<Arc<dyn HandoffOwner>>,
    ) -> Self {
        Self { readiness, handoff }
    }

    fn collect(
        &self,
        ctx: &Context,
        wid: &str,
        cid: &str,
        include_readiness: bool,
    ) -> Result<SourceSnapshot> {
        // Resolve the authoritative registry and authorization before reading any
        // transcript, canonical ledger, or invoking another owner's callback.
        let manifest = ctx.workspace(wid, "workspace.read")?;
        let root = ctx.projects.metadata_root(&manifest)?;
        let readiness_owner = if include_readiness && messages::is_retired_general(cid) {
            Some(self.readiness.as_ref().ok_or_else(|| {
                Error::new(
                    503,
                    "projection_readiness_owner_required",
                    "Native workspace readiness owner is required.",
                )
            })?)
        } else {
            None
        };
        let mut activity = read_document(
            &root,
            "activity",
            ".creator/activity.json",
            json!({"workspaceId":wid,"entries":[]}),
        )?;
        for entry in rows_mut(&mut activity, "entries") {
            for key in [
                "actorUserId",
                "actorTenantId",
                "requestId",
                "authProvider",
                "entitlementSource",
            ] {
                if entry.get(key).string().is_none_or(JsString::is_empty) {
                    entry[key] = Json::String("legacy:unknown".into());
                }
            }
        }
        let archive = read_document(
            &root,
            "archive",
            ".creator/archive-deletions.json",
            json!([]),
        )?;
        let mut loops = read_document(
            &root,
            "loops",
            ".creator/agent-loops.json",
            json!({"workspaceId":wid,"runs":[]}),
        )?;
        let tombstones = archive.array();
        rows_mut(&mut loops, "runs").retain(|run| {
            !tombstones.iter().any(|record| {
                record.get("conversationId").string() == run.get("conversationId").string()
                    || record["runIds"]
                        .array()
                        .iter()
                        .any(|id| id.string() == run["id"].string())
            })
        });
        for run in rows_mut(&mut loops, "runs") {
            sanitize_run(run)?;
        }
        let mut assistant = read_document(
            &root,
            "assistant",
            ".creator/assistant-history.json",
            json!({"workspaceId":wid,"turns":[]}),
        )?;
        for turn in rows_mut(&mut assistant, "turns") {
            retain_paths(turn, &["changedPaths"]);
            retain_objects(turn, &["fileChanges"], "path");
        }
        // The canonical owner also retains the source's additive legacy-ledger
        // publication behavior; do not replace corrupt evidence with "missing".
        let canonical = canonical_turns::read_existing(ctx, wid, cid)?.into_evidence();
        let readiness = readiness_owner
            .map(|owner| owner.readiness(ctx, wid))
            .transpose()?;
        let activity_rows = take_rows(&mut activity, "entries");
        let loop_rows = take_rows(&mut loops, "runs");
        let assistant_rows = take_rows(&mut assistant, "turns");
        let raw_legacy = RawLegacySources {
            activity: Json::Object(
                [("entries".into(), Json::Array(activity_rows.clone()))]
                    .into_iter()
                    .collect(),
            ),
            agent_loops: Json::Object(
                [("runs".into(), Json::Array(loop_rows.clone()))]
                    .into_iter()
                    .collect(),
            ),
            assistant_history: Json::Object(
                [("turns".into(), Json::Array(assistant_rows.clone()))]
                    .into_iter()
                    .collect(),
            ),
        };
        Ok(SourceSnapshot {
            activity: ActivitySource {
                entries: activity_rows.iter().map(scalar_view).collect(),
            },
            agent_loops: AgentLoopSource {
                runs: loop_rows.iter().map(scalar_view).collect(),
            },
            assistant_history: AssistantSource {
                turns: assistant_rows.iter().map(scalar_view).collect(),
            },
            readiness,
            canonical_evidence: Value::Null,
            raw_canonical_evidence: Some(canonical),
            raw_legacy: Some(raw_legacy),
        })
    }
}
impl ProjectionOwner for NativeConversationSources {
    fn supports_slice_witness(&self) -> bool { true }
    fn sources(&self, ctx: &Context, wid: &str, cid: &str) -> Result<SourceSnapshot> {
        self.collect(ctx, wid, cid, false)
    }
    fn sources_for_report(
        &self,
        ctx: &Context,
        wid: &str,
        cid: &str,
        include_readiness: bool,
    ) -> Result<SourceSnapshot> {
        self.collect(ctx, wid, cid, include_readiness)
    }
    fn handoff_run(&self, scope: &HandoffScope<'_>) -> Result<HandoffRun> {
        self.handoff
            .as_ref()
            .ok_or_else(|| {
                Error::new(
                    503,
                    "fn3_handoff_owner_required",
                    "Native verified handoff owner is required.",
                )
            })?
            .handoff_run(scope)
    }
}

fn read_document(root: &Path, kind: &str, relative: &str, empty: Value) -> Result<Json> {
    let path = codevalanche_projects::fs::checked_path(root, relative, false)?;
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return shadow::normalize(kind, &raw_value(&empty))
        }
        Err(error) => return Err(error.into()),
    };
    // fs.readFile(..., "utf8") uses replacement decoding. This is distinct from
    // replacing a JSON string's valid isolated UTF-16 escape, which is refused.
    let source = String::from_utf8_lossy(&bytes);
    if matches!(kind, "activity" | "loops") && JsString::from(source.as_ref()).trim().is_empty() {
        return shadow::normalize(kind, &raw_value(&empty));
    }
    let raw: Json = serde_json::from_str(&source)?;
    shadow::normalize(kind, &raw)
}
fn rows_mut<'a>(document: &'a mut Json, key: &str) -> &'a mut Vec<Json> {
    match &mut document[key] {
        Json::Array(rows) => rows,
        _ => panic!("captured history schema"),
    }
}
fn take_rows(document: &mut Json, key: &str) -> Vec<Json> {
    std::mem::take(rows_mut(document, key))
}
fn at_mut<'a>(value: &'a mut Json, keys: &[&str]) -> Option<&'a mut Json> {
    let mut current = value;
    for key in keys {
        current = match current {
            Json::Object(map) => map.get_mut(&JsString::from(*key))?,
            _ => return None,
        };
    }
    Some(current)
}
fn readable(value: &Json) -> bool {
    // The policy inspects syntax and protected names. A surrogate and its
    // replacement each occupy one UTF-16 unit here; the original path remains
    // the stored and rendered value and is never used to open a file here.
    value.string().is_some_and(|path| {
        codevalanche_projects::files::tree::readable(&String::from_utf16_lossy(path.units()))
            .is_ok()
    })
}
fn array_mut(value: &mut Json) -> Option<&mut Vec<Json>> {
    if let Json::Array(rows) = value {
        Some(rows)
    } else {
        None
    }
}
fn retain_paths(value: &mut Json, keys: &[&str]) {
    if let Some(rows) = at_mut(value, keys).and_then(array_mut) {
        rows.retain(readable);
    }
}
fn retain_objects(value: &mut Json, keys: &[&str], path_key: &str) {
    if let Some(rows) = at_mut(value, keys).and_then(array_mut) {
        rows.retain(|row| readable(&row[path_key]));
    }
}
fn sanitize_run(run: &mut Json) -> Result<()> {
    let system_only = !run["changedPaths"].array().is_empty()
        && run["systemChangedPaths"].array().is_empty()
        && run["fallbackUsed"].bool()
        && run["plan"]["writePaths"].array().is_empty()
        && run["plan"]["preflight"]["status"].eq("blocked")
        && run["plan"]["preflight"]["acceptedWriteCount"]
            .number()
            .is_some_and(|n| n <= 0.0);
    if system_only {
        let mut seen = HashSet::new();
        run["systemChangedPaths"] = Json::Array(
            run["changedPaths"]
                .array()
                .iter()
                .filter(|p| seen.insert(p.string().unwrap().clone()))
                .cloned()
                .collect::<Vec<_>>(),
        );
        run["changedPaths"] = Json::Array(vec![]);
    }
    if let Some(findings) = at_mut(run, &["evaluationReport", "findings"]).and_then(array_mut) {
        for finding in findings {
            if !readable(&finding["path"]) {
                if let Json::Object(map) = finding {
                    map.shift_remove(&JsString::from("path"));
                }
            }
        }
    }
    for keys in [
        &["changedPaths"][..],
        &["systemChangedPaths"],
        &["plan", "readPaths"],
        &["plan", "writePaths"],
        &["plan", "intent", "candidateReadPaths"],
        &["plan", "intent", "suggestedWritePaths"],
        &["plan", "intakeAlignment", "routeTargets"],
        &["plan", "intakeAlignment", "contractTargets"],
        &["plan", "changeScope", "targetPaths"],
        &["plan", "changeScope", "allowedWritePaths"],
        &["plan", "changeScope", "readBeforeWritePaths"],
        &["plan", "changeScope", "blockedWritePaths"],
        &["plan", "changeScope", "routeTargets"],
        &["verification", "runtimeFixPlan", "candidatePaths"],
        &["qualityFollowUp", "targetPaths"],
        &["qualityFollowUp", "changedPaths"],
        &["runtimeDiagnostics", "targetPaths"],
        &["runtimeDiagnostics", "changedPaths"],
        &["finalization", "changedPaths"],
        &["visualDiff", "changedPaths"],
    ] {
        retain_paths(run, keys);
    }
    for key in ["steps", "iterations"] {
        for entry in rows_mut(run, key) {
            retain_paths(entry, &["changedPaths"]);
        }
    }
    for (keys, path) in [
        (&["plan", "preflight", "files"][..], "path"),
        (&["plan", "preflight", "rejectedFiles"], "path"),
        (
            &["finalization", "conformance", "blockingIssues"],
            "sourceFile",
        ),
        (&["finalization", "conformance", "warnings"], "sourceFile"),
        (&["promptContext", "omittedInventory"], "path"),
    ] {
        retain_objects(run, keys, path);
    }
    if let Some(issues) =
        at_mut(run, &["verification", "runtimeFixPlan", "issues"]).and_then(array_mut)
    {
        issues.retain_mut(|issue| {
            let originally_empty = issue["candidatePaths"].array().is_empty();
            retain_paths(issue, &["candidatePaths"]);
            originally_empty || !issue["candidatePaths"].array().is_empty()
        });
    }
    if run["promptContext"]["coordinationRecovery"]
        .object()
        .is_some()
    {
        sanitize_recovery(&mut run["promptContext"]["coordinationRecovery"])?;
    } else {
        run["promptContext"]["coordinationRecovery"] = Json::Null;
    }
    Ok(())
}
fn bounded_string(value: &Json, limit: usize, trim: bool) -> Result<Json> {
    let text = value
        .string()
        .expect("captured coordination schema")
        .clone();
    let text = if trim { text.trim() } else { text };
    Ok(Json::String(text.slice(0, limit)))
}
fn sanitize_recovery(recovery: &mut Json) -> Result<()> {
    let bounded_readable =
        |value: &Json| value.string().is_some_and(|path| path.len() <= 260) && readable(value);
    for key in ["changedPaths", "overlappingPaths"] {
        rows_mut(recovery, key).retain(bounded_readable);
        rows_mut(recovery, key).truncate(10);
    }
    if !readable(&recovery["selectedPath"]) {
        recovery["selectedPath"] = Json::Null;
    }
    if let Some(diffs) = at_mut(recovery, &["changedFileDiffs"]).and_then(array_mut) {
        diffs.retain(|diff| bounded_readable(&diff["path"]));
        diffs.truncate(5);
        for diff in diffs {
            let hunks = rows_mut(diff, "hunks");
            hunks.truncate(3);
            for hunk in hunks.iter_mut() {
                hunk["header"] = bounded_string(&hunk["header"], 160, true)?;
                let lines = rows_mut(hunk, "lines");
                lines.truncate(12);
                for line in lines {
                    line["content"] = bounded_string(&line["content"], 240, false)?;
                }
            }
            hunks.retain(|hunk| hunk["header"].string().is_some_and(|s| !s.is_empty()));
        }
    }
    Ok(())
}
