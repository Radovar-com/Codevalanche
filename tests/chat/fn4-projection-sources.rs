use codevalanche_conversations::{
    projection::{HandoffRun, HandoffScope, ProjectionOwner},
    projection_sources::{HandoffOwner, NativeConversationSources, ReadinessOwner},
    *,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
#[path = "fn4-frozen-node.rs"]
mod node;
fn fixture() -> (tempfile::TempDir, Context, String) {
    std::env::set_var("CODEVALANCHE_WORKSPACE_GIT_INIT", "0");
    let root =
        tempfile::tempdir_in(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
            .unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: root.path().join("projects"),
        profile_dir: root.path().join("profile"),
        home_dir: root.path().join("home"),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        now: "2026-10-29T12:00:00.000Z".into(),
        authorization: None,
    });
    let wid = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Source fixture"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .into();
    (root, ctx, wid)
}
fn plain(value: &codevalanche_conversations::imports::raw::Json) -> Value {
    serde_json::from_str(&value.stringify(false)).unwrap()
}
fn write_documents(root: &Path, docs: &Value) {
    for (key, name) in [
        ("activity", "activity.json"),
        ("loops", "agent-loops.json"),
        ("assistant", "assistant-history.json"),
        ("archive", "archive-deletions.json"),
    ] {
        std::fs::write(
            root.join(".creator").join(name),
            serde_json::to_vec_pretty(&docs[key]).unwrap(),
        )
        .unwrap();
    }
}
fn tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(base: &Path, root: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in std::fs::read_dir(root).unwrap() {
            let p = entry.unwrap().path();
            if p.is_dir() {
                walk(base, &p, out)
            } else {
                out.insert(
                    p.strip_prefix(base).unwrap().to_owned(),
                    std::fs::read(p).unwrap(),
                );
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}
#[test]
fn actual_history_readers_match_without_read_time_retention_or_dedup() {
    let (_root, ctx, wid) = fixture();
    let registry = ctx.projects.workspace_dir(&wid).unwrap();
    let docs = plain(&node::history("plain", "files", &wid));
    write_documents(&registry, &docs);
    let before = tree(&registry);
    let expected = plain(&node::history("plain", "read", &wid));
    let source = NativeConversationSources::new(None, None)
        .sources(&ctx, &wid, "c")
        .unwrap();
    assert_eq!(
        source.agent_loops.runs[0]["promptContext"]["coordinationRecovery"],
        expected["agentLoops"]["runs"][0]["promptContext"]["coordinationRecovery"]
    );
    assert_eq!(
        serde_json::to_value(&source.activity).unwrap(),
        expected["activity"]
    );
    assert_eq!(
        serde_json::to_value(&source.agent_loops).unwrap(),
        expected["agentLoops"]
    );
    assert_eq!(
        serde_json::to_value(&source.assistant_history).unwrap(),
        expected["assistantHistory"]
    );
    assert_eq!(source.activity.entries.len(), 83);
    assert_eq!(source.agent_loops.runs.len(), 65);
    assert_eq!(source.assistant_history.turns.len(), 55);
    assert!(source.canonical_evidence.is_null());
    assert_eq!(
        source
            .raw_canonical_evidence
            .unwrap()
            .get("state")
            .text()
            .unwrap(),
        "missing"
    );
    assert_eq!(tree(&registry), before);
}
#[test]
fn missing_blank_and_invalid_files_follow_each_source_contract() {
    let (_root, ctx, wid) = fixture();
    let registry = ctx.projects.workspace_dir(&wid).unwrap();
    let source = NativeConversationSources::new(None, None);
    let missing = source.sources(&ctx, &wid, "c").unwrap();
    assert!(missing.agent_loops.runs.is_empty());
    assert!(missing.assistant_history.turns.is_empty());
    std::fs::write(registry.join(".creator/activity.json"), b" \r\n").unwrap();
    std::fs::write(registry.join(".creator/agent-loops.json"), b" \r\n").unwrap();
    assert!(source.sources(&ctx, &wid, "c").is_ok());
    std::fs::write(registry.join(".creator/assistant-history.json"), b" ").unwrap();
    assert!(source.sources(&ctx, &wid, "c").is_err());
    std::fs::write(
        registry.join(".creator/assistant-history.json"),
        serde_json::to_vec(&json!({"workspaceId":wid,"turns":[]})).unwrap(),
    )
    .unwrap();
    std::fs::write(registry.join(".creator/archive-deletions.json"), b" ").unwrap();
    assert!(source.sources(&ctx, &wid, "c").is_err());
}
#[test]
fn valid_legacy_utf16_is_preserved_without_shadow_text_or_key_collisions() {
    let (_root, ctx, wid) = fixture();
    let registry = ctx.projects.workspace_dir(&wid).unwrap();
    let docs = node::history("utf16", "files", &wid);
    for (key, name) in [
        ("activity", "activity.json"),
        ("loops", "agent-loops.json"),
        ("assistant", "assistant-history.json"),
        ("archive", "archive-deletions.json"),
    ] {
        std::fs::write(
            registry.join(".creator").join(name),
            docs.get(key).stringify(false),
        )
        .unwrap();
    }
    let before = tree(&registry);
    let expected = node::history("utf16", "read", &wid);
    let source = NativeConversationSources::new(None, None)
        .sources(&ctx, &wid, "c")
        .unwrap();
    let raw = source.raw_legacy.unwrap();
    use codevalanche_conversations::canonical_turns::stable_json;
    assert_eq!(
        stable_json(&raw.activity),
        stable_json(expected.get("activity"))
    );
    assert_eq!(
        stable_json(&raw.agent_loops),
        stable_json(expected.get("agentLoops"))
    );
    assert_eq!(
        stable_json(&raw.assistant_history),
        stable_json(expected.get("assistantHistory"))
    );
    assert_eq!(tree(&registry), before);
}
struct Owners {
    readiness: AtomicUsize,
    handoff: AtomicUsize,
}
impl ReadinessOwner for Owners {
    fn readiness(&self, _: &Context, _: &str) -> Result<Value> {
        self.readiness.fetch_add(1, Ordering::SeqCst);
        Ok(json!({"generatedAt":"2026-10-29T12:00:00.000Z","overallStatus":"warn"}))
    }
}
impl HandoffOwner for Owners {
    fn handoff_run(&self, scope: &HandoffScope<'_>) -> Result<HandoffRun> {
        self.handoff.fetch_add(1, Ordering::SeqCst);
        Ok(HandoffRun {
            verified: true,
            clean: true,
            tenant_id: scope.tenant_id.into(),
            workspace_id: scope.workspace_id.into(),
            conversation_id: scope.conversation_id.into(),
            root_ref: format!("local:{}", scope.workspace_root.display()),
            status: "finished".into(),
            execution_context: None,
        })
    }
}
#[test]
fn only_requested_readiness_and_runtime_handoff_require_real_owners() {
    let (_root, ctx, wid) = fixture();
    let missing = NativeConversationSources::new(None, None);
    assert!(missing.sources(&ctx, &wid, "default").is_ok());
    assert_eq!(
        missing
            .sources_for_report(&ctx, &wid, "default", true)
            .unwrap_err()
            .status,
        503
    );
    let owners = Arc::new(Owners {
        readiness: AtomicUsize::new(0),
        handoff: AtomicUsize::new(0),
    });
    let source = NativeConversationSources::new(Some(owners.clone()), Some(owners.clone()));
    assert!(source
        .sources(&ctx, &wid, "default")
        .unwrap()
        .readiness
        .is_none());
    assert!(source
        .sources_for_report(&ctx, &wid, "c", true)
        .unwrap()
        .readiness
        .is_none());
    assert!(source
        .sources_for_report(&ctx, &wid, "default", true)
        .unwrap()
        .readiness
        .is_some());
    assert_eq!(owners.readiness.load(Ordering::SeqCst), 1);
    let registry = ctx.projects.workspace_dir(&wid).unwrap();
    let scope = HandoffScope {
        tenant_id: "tenant",
        workspace_id: &wid,
        conversation_id: "c",
        workspace_root: &registry,
        run_id: "run",
    };
    assert_eq!(missing.handoff_run(&scope).unwrap_err().status, 503);
    assert!(source.handoff_run(&scope).unwrap().verified);
    assert_eq!(owners.handoff.load(Ordering::SeqCst), 1);
}
#[test]
fn canonical_corruption_is_not_faked_missing_and_authorization_precedes_readers() {
    let (_root, ctx, wid) = fixture();
    let source = NativeConversationSources::new(None, None);
    let identity = canonical_turns::Identity {
        tenant_id: "tenant".into(),
        workspace_id: wid.as_str().into(),
        conversation_id: "c".into(),
    };
    let paths = canonical_turns::paths(
        &ctx.projects.profile_dir.join("context-os"),
        &identity,
        canonical_turns::Domains::Canonical,
    )
    .unwrap();
    std::fs::create_dir_all(&paths.ledger_dir).unwrap();
    std::fs::write(&paths.ledger_file, b"not-json\n").unwrap();
    assert!(source.sources(&ctx, &wid, "c").is_err());
    let mut other = ctx.clone();
    other.projects.owner_id = "other".into();
    let error = source.sources(&other, &wid, "c").unwrap_err();
    assert_eq!(error.status, 403);
}

#[test]
fn adopted_sources_use_the_registered_sidecar_and_reload_same_length_replacements() {
    let (root, ctx, _) = fixture();
    let external = root.path().join("adopted-code");
    std::fs::create_dir_all(external.join(".creator")).unwrap();
    let made = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Adopted source","templateId":"general_code_project","rootDir":external}),
    )
    .unwrap();
    let wid = made["workspace"]["id"].as_str().unwrap();
    let registry = ctx.projects.workspace_dir(wid).unwrap();
    let docs = plain(&node::history("plain", "files", &wid));
    write_documents(&registry, &docs);
    // Stale metadata in the adopted code folder is neither a fallback nor an
    // alternate authority once the registry owns the metadata sidecar.
    std::fs::write(
        external.join(".creator/assistant-history.json"),
        b"broken-code-folder-data",
    )
    .unwrap();
    let external_before = tree(&external);
    let mut expected = plain(&node::history("plain", "read", wid));
    let reader = NativeConversationSources::new(None, None);
    let first = reader.sources(&ctx, wid, "c").unwrap();
    assert_eq!(
        serde_json::to_value(&first.assistant_history).unwrap(),
        expected["assistantHistory"]
    );
    let file = registry.join(".creator/assistant-history.json");
    let before = std::fs::read_to_string(&file).unwrap();
    let after = before.replace("summary 0", "changed 0");
    assert_eq!(before.len(), after.len());
    assert_ne!(before, after);
    std::fs::write(&file, after).unwrap();
    expected["assistantHistory"]["turns"][0]["summary"] = json!("changed 0");
    let second = reader.sources(&ctx, wid, "c").unwrap();
    assert_eq!(
        serde_json::to_value(&second.assistant_history).unwrap(),
        expected["assistantHistory"]
    );
    assert_eq!(second.assistant_history.turns[0]["summary"], "changed 0");
    assert_eq!(tree(&external), external_before);
}
