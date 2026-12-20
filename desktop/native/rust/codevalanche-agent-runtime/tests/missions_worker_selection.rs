use codevalanche_conversations::{conversations, projection::{self, HandoffRun, HandoffScope, ProjectionOwner, SourceSnapshot}, Context};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[path = "../../../../src-tauri/src/native_composition/missions_agent_selection.rs"]
mod selection;

struct Empty;
impl ProjectionOwner for Empty {
    fn sources(&self, _: &Context, _: &str, _: &str) -> codevalanche_conversations::Result<SourceSnapshot> {
        Ok(serde_json::from_value(json!({"activity":{"entries":[]},"agentLoops":{"runs":[]},"assistantHistory":{"turns":[]},"readiness":null,"canonicalEvidence":{"state":"missing"}})).unwrap())
    }
    fn handoff_run(&self, _: &HandoffScope<'_>) -> codevalanche_conversations::Result<HandoffRun> { unreachable!() }
}

fn fixture() -> (tempfile::TempDir, Context, String, String) {
    let temp = tempfile::tempdir().unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: temp.path().join("workspaces"), profile_dir: temp.path().join("profile"), home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(), owner_id: "worker-owner".into(), now: "2026-11-12T21:00:00.000Z".into(), authorization: None,
    });
    let workspace = registry::handle(&ctx.projects, "POST", None, &BTreeMap::new(), &json!({"name":"Worker binding"})).unwrap()["workspace"]["id"].as_str().unwrap().to_owned();
    let conversation = conversations::create(&ctx, &workspace, &json!({"title":"Delegated task"})).unwrap()["id"].as_str().unwrap().to_owned();
    (temp, ctx, workspace, conversation)
}

#[test]
fn missions_worker_selection_survives_real_persistence_and_native_report_projection() {
    let (_temp, ctx, wid, cid) = fixture();
    let input = json!({"selectedModelId":"claude:claude-haiku-5-5", "modelChoice":{"connectionId":"claude-subscription","driverId":"anthropic-cli","modelId":"claude-haiku-5-5","harnessId":"claude-code"},
        "nativePermission":{"contractId":"claude-code","value":"bypassPermissions","native":{"permissionMode":"bypassPermissions"}}});
    selection::remember(&ctx, &wid, &cid, &input).unwrap();
    let mut restarted = Context::new(ctx.projects.clone());
    restarted.projects.now = "2026-11-12T21:01:00.000Z".into();
    let row = conversations::get(&restarted, &wid, &cid).unwrap().unwrap();
    let preference = json!({"modelChoice":input["modelChoice"],"reasoningEffort":null});
    assert_eq!(row["modelPreference"], preference, "a fresh worker must retain its own account/harness/model instead of falling back to the coordinator");
    assert_eq!(row["permissionMode"], "bypassPermissions");
    let before = std::fs::read(ctx.metadata_root(&wid, "workspace.read").unwrap().join(".creator/conversations.json")).unwrap();
    selection::remember(&restarted, &wid, &cid, &input).unwrap();
    assert_eq!(std::fs::read(ctx.metadata_root(&wid, "workspace.read").unwrap().join(".creator/conversations.json")).unwrap(), before, "a replay must not invent a new content revision");
    let report = serde_json::to_value(projection::report(&restarted, &wid, &cid, &projection::ReportOptions::default(), &Empty).unwrap()).unwrap();
    assert_eq!(report["modelPreference"], preference, "the worker chat and pane read this actual report");
    assert_eq!(report["permissionMode"], "bypassPermissions");
    assert_eq!(report["reasoningEffort"], Value::Null, "the worker model's default effort is its own");
    assert_eq!(report["modelId"], row["modelId"], "the existing preference contract owns its legacy mirror");
}

#[test]
fn worker_effort_follows_its_own_model_and_clears_the_previous_models_setting() {
    let (_temp, ctx, wid, cid) = fixture();
    let mut input = json!({"selectedModelId":"codex:gpt-6-luna", "modelChoice":{"connectionId":"codex-subscription","driverId":"codex","modelId":"gpt-6-luna","harnessId":"codex"},
        "reasoningEffort":"high", "nativePermission":{"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}}});
    selection::remember(&ctx, &wid, &cid, &input).unwrap();
    let report = || serde_json::to_value(projection::report(&ctx, &wid, &cid, &projection::ReportOptions::default(), &Empty).unwrap()).unwrap();
    assert_eq!(report()["reasoningEffort"], "high", "both exact preference and legacy report field describe the actual run");
    input.as_object_mut().unwrap().remove("reasoningEffort");
    selection::remember(&ctx, &wid, &cid, &input).unwrap();
    assert_eq!(report()["reasoningEffort"], Value::Null);
    assert_eq!(report()["modelPreference"]["reasoningEffort"], Value::Null);
}
