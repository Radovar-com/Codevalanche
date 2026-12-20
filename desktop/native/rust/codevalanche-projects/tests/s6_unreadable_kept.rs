//! Ș6 FINAL-8 (28 Nov 2026): a data file this build cannot read (damaged, past its size, written
//! by another build) is never written over by the next save. Before, two files were read as empty
//! and then overwritten with only the new item:
//! - the unsent words of a project's conversations (`studio-ui-state.json`), at the first
//!   keystroke in any conversation of the project;
//! - the chats of projects already removed (`deleted-project-chats.json`), whose leftovers in the
//!   agent journals are cleaned from that list, at the next Remove project.
//! Now the unreadable file is moved aside, next to the new one, with its bytes as they were.
use codevalanche_projects::{registry, studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, path::PathBuf};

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
        now: "2026-11-28T00:00:00.000Z".into(),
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
fn save(ctx: &ProjectsContext, m: &Value, conversation: &str, body: &str) {
    studio::handle(
        ctx,
        m,
        "PATCH",
        "studio-ui-state",
        &BTreeMap::new(),
        &json!({"conversationId":conversation,"composerDraft":{"body":body,"updatedAt":"2026-11-28T00:00:01.000Z"}}),
    )
    .unwrap();
}
/// Every file in `dir` whose name starts with `prefix`, with its bytes.
fn files(dir: &Path, prefix: &str) -> BTreeMap<String, Vec<u8>> {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().starts_with(prefix))
        .map(|e| (e.file_name().to_string_lossy().into_owned(), std::fs::read(e.path()).unwrap()))
        .collect()
}
fn kept_aside(dir: &Path, name: &str, bytes: &[u8]) -> bool {
    files(dir, &format!("{name}.corrupt-")).values().any(|kept| kept == bytes)
}

#[test]
fn s6_unsent_words_in_a_file_this_build_cannot_read_are_kept_aside_not_written_over() {
    let (_t, ctx) = context();
    let m = project(&ctx, "project-a");
    let creator = ctx.metadata_root(&m).unwrap().join(".creator");
    // Damaged (a cut write, a disk error) and written by another build: both read as empty.
    let damaged = br#"{"schemaVersion":1,"workspaceId":"project-a","composerDrafts":{"c1":{"body":"words of c1"#.to_vec();
    let other_schema = serde_json::to_vec(&json!({"schemaVersion":2,"workspaceId":"project-a","composerDrafts":{"c1":{"body":"words of c1"}},"updatedAt":"2026-11-28T00:00:00.000Z"})).unwrap();
    for (case, bytes) in [("damaged", damaged), ("another schema", other_schema)] {
        for old in files(&creator, "studio-ui-state.json").keys() {
            std::fs::remove_file(creator.join(old)).unwrap();
        }
        std::fs::write(creator.join("studio-ui-state.json"), &bytes).unwrap();
        save(&ctx, &m, "c2", "words of c2");
        assert!(
            kept_aside(&creator, "studio-ui-state.json", &bytes),
            "{case}: the first keystroke in c2 wrote over c1's words; files: {:?}",
            files(&creator, "studio-ui-state.json").keys().collect::<Vec<_>>()
        );
        let now = studio::handle(&ctx, &m, "GET", "studio-ui-state", &BTreeMap::new(), &Value::Null).unwrap();
        assert_eq!(now["composerDrafts"]["c2"]["body"], "words of c2", "{case}: the new words are saved");
    }
}

#[test]
fn s6_a_readable_file_is_saved_in_place_with_nothing_set_aside() {
    let (_t, ctx) = context();
    let m = project(&ctx, "project-a");
    let creator = ctx.metadata_root(&m).unwrap().join(".creator");
    save(&ctx, &m, "c1", "words of c1");
    save(&ctx, &m, "c2", "words of c2");
    assert_eq!(files(&creator, "studio-ui-state.json").len(), 1, "one file, nothing aside");
}

#[test]
fn s6_the_chats_of_projects_removed_earlier_survive_a_list_this_build_cannot_read() {
    let (_t, ctx) = context();
    std::fs::create_dir_all(&ctx.profile_dir).unwrap();
    let list = ctx.profile_dir.join("deleted-project-chats.json");
    let orphan = ctx.home_dir.join("old-profile/cws_new/.creator");
    std::fs::create_dir_all(&orphan).unwrap();
    std::fs::write(orphan.join("conversations.json"), r#"{"conversations":[{"id":"cwc_new"}]}"#).unwrap();
    let damaged = br#"{"format":"codevalanche.desktop.deleted_project_chats.v1","tenants":{"fixture":{"cws_old":["cwc_old""#.to_vec();
    let newer = serde_json::to_vec(&json!({"format":"codevalanche.desktop.deleted_project_chats.v2","tenants":{"fixture":{"cws_old":["cwc_old"]}}})).unwrap();
    for (case, bytes) in [("damaged", damaged), ("written by a newer build", newer)] {
        for old in files(&ctx.profile_dir, "deleted-project-chats.json").keys() {
            std::fs::remove_file(ctx.profile_dir.join(old)).unwrap();
        }
        std::fs::write(&list, &bytes).unwrap();
        assert_eq!(registry::remember_project_chats(&ctx, "cws_new", &orphan), 1, "{case}: the new project is listed");
        assert!(
            kept_aside(&ctx.profile_dir, "deleted-project-chats.json", &bytes),
            "{case}: removing a project wrote over the chats of the ones removed earlier; files: {:?}",
            files(&ctx.profile_dir, "deleted-project-chats.json").keys().collect::<Vec<_>>()
        );
    }
    // A readable list is extended in place, as before.
    for old in files(&ctx.profile_dir, "deleted-project-chats.json").keys() {
        std::fs::remove_file(ctx.profile_dir.join(old)).unwrap();
    }
    assert_eq!(registry::remember_project_chats(&ctx, "cws_new", &orphan), 1);
    assert_eq!(registry::remember_project_chats(&ctx, "cws_other", &orphan), 1);
    assert_eq!(files(&ctx.profile_dir, "deleted-project-chats.json").len(), 1, "one file, nothing aside");
    assert_eq!(registry::deleted_project_chats(&ctx).len(), 2);
}
