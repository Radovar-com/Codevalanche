//! Plan .28 (3 Dec 2026): after an update rolls back to `.27`, `.27` must read the unsent words
//! this build wrote, with nothing lost and nothing coming back. `.27`'s reader is frozen in
//! `rollback_27/studio_ui_27.rs`; this build writes through its real route, and the file it leaves
//! on disk is read by `.27`. A change to the draft format that `.27` would drop (a draft read as
//! absent), alter (other words, references, mode or folder) or resurrect (a clear forgotten)
//! fails here.
use codevalanche_projects::{studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

#[path = "rollback_27/studio_ui_27.rs"]
mod v27;

fn context() -> (tempfile::TempDir, ProjectsContext) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .expect("FN1_TEST_ROOT must name worktree-local test storage");
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-03T00:00:00.000Z".into(),
        authorization: None,
    };
    (temp, ctx)
}
fn project(ctx: &ProjectsContext, id: &str) -> Value {
    let root = ctx.workspace_dir(id).unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":id,"tenantId":"fixture","ownerId":"owner","rootDir":root,"name":id,"slug":id,"templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    manifest
}
fn patch(ctx: &ProjectsContext, m: &Value, conversation: &str, draft: Value) {
    studio::handle(ctx, m, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":conversation,"composerDraft":draft}))
        .unwrap();
}

/// The fields a person would miss: words, references, mode, model, effort, folder, clock.
const KEPT: &[&str] = &["body", "references", "mode", "modelId", "reasoningEffort", "executionContext", "workspaceRevision", "updatedAt"];

#[test]
fn rollback_27_reads_every_draft_this_build_wrote_without_loss_or_resurrection() {
    let (_temp, mut ctx) = context();
    let m = project(&ctx, "p1");
    let drafts = [
        ("plain", json!({"body":"cuvinte nescrise încă","updatedAt":"2026-12-03T00:00:01.000Z"})),
        ("exact", json!({"body":"cu model","modelId":"claude-opus-5-5","reasoningEffort":"high","mode":"plan","references":["@src/main.rs"],"workspaceRevision":"r7","updatedAt":"2026-12-03T00:00:02.000Z"})),
        ("folder", json!({"body":"în worktree","executionContext":{"additionalFolderPaths":["D:/extra"],"environment":{"kind":"new-worktree","branch":"feature/x","startPoint":"main"}},"updatedAt":"2026-12-03T00:00:03.000Z"})),
        ("emoji", json!({"body":"ă î ș ț 🚀\nlinia doi","updatedAt":"2026-12-03T00:00:04.000Z"})),
        ("sent", json!({"body":"trimis deja","updatedAt":"2026-12-03T00:00:05.000Z"})),
    ];
    for (conversation, draft) in &drafts {
        patch(&ctx, &m, conversation, draft.clone());
    }
    // Sent: cleared. A rollback must not bring these words back.
    // The person clears after typing: the clear happens on a later clock than the words.
    ctx.now = "2026-12-03T00:00:06.000Z".into();
    studio::handle(&ctx, &m, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":"sent","composerDraft":null}))
        .unwrap();

    let ours = studio::handle(&ctx, &m, "GET", "studio-ui-state", &BTreeMap::new(), &Value::Null).unwrap();
    let path = ctx.metadata_root(&m).unwrap().join(".creator/studio-ui-state.json");
    let on_disk: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let theirs = v27::normalize(on_disk, &m["id"]).expect(".27 reads the whole file this build wrote");

    let ours_drafts = ours["composerDrafts"].as_object().unwrap();
    let theirs_drafts = theirs["composerDrafts"].as_object().unwrap();
    assert_eq!(
        ours_drafts.keys().collect::<Vec<_>>(),
        theirs_drafts.keys().collect::<Vec<_>>(),
        ".27 sees exactly the conversations with unsent words"
    );
    for (conversation, draft) in ours_drafts {
        for field in KEPT {
            assert_eq!(theirs_drafts[conversation].get(*field), draft.get(*field), "{conversation}.{field} after rollback");
        }
    }
    assert!(theirs_drafts.get("sent").is_none(), "a sent draft does not come back on .27");
    assert!(theirs["composerDraftClearedAt"].get("sent").is_some(), ".27 keeps the clear that refuses a late save");
}
