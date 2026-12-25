//! The files of a draft are kept beside its words, by their server ids, so a restart shows both.
use codevalanche_projects::{studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

const AT: &str = "2026-12-23T10:00:00.000Z";
const LATER: &str = "2026-12-23T10:00:05.000Z";

fn project() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT").map(PathBuf::from).expect("FN1_TEST_ROOT must name worktree-local test storage");
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-23T11:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("p").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let m = json!({"id":"p","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"p","slug":"p","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &m).unwrap();
    (temp, ctx, m)
}
fn save(ctx: &ProjectsContext, m: &Value, draft: Value) -> Value {
    studio::handle(ctx, m, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":"conv_1","composerDraft":draft})).unwrap()
}
fn read(ctx: &ProjectsContext, m: &Value) -> Value {
    studio::handle(ctx, m, "GET", "studio-ui-state", &BTreeMap::new(), &Value::Null).unwrap()["composerDrafts"]["conv_1"].clone()
}
fn file(id: &str) -> Value {
    json!({"localId":format!("local-{id}"),"id":id,"batchId":"b1","fileName":"notes.txt","mimeType":"text/plain","sizeBytes":12,"kind":"document",
        "largePaste":{"charCount":12,"lineCount":1,"byteCount":12}})
}
fn unsent(ctx: &ProjectsContext, m: &Value) -> Option<Vec<String>> {
    let mut ids: Vec<_> = studio::ui::unsent_files(&ctx.metadata_root(m).unwrap().join(".creator"))?.into_iter().collect();
    ids.sort();
    Some(ids)
}

#[test]
fn a_draft_is_read_back_with_its_files_and_the_ones_taken_out() {
    let (_t, ctx, m) = project();
    let removed = json!({"batchId":"b1","ids":["att_0"]});
    let mut sent = file("att_1");
    sent["previewUrl"] = json!("blob:x");
    save(&ctx, &m, json!({"body":"look at this","updatedAt":AT,"attachments":[sent],"removedAttachments":removed}));
    let draft = read(&ctx, &m);
    assert_eq!(draft["attachments"], json!([file("att_1")]));
    assert_eq!(draft["removedAttachments"], removed);
}

#[test]
fn a_draft_with_files_and_no_words_is_a_draft() {
    let (_t, ctx, m) = project();
    save(&ctx, &m, json!({"body":"","updatedAt":AT,"attachments":[file("att_1")]}));
    assert_eq!(read(&ctx, &m)["attachments"], json!([file("att_1")]));
    // Taking the last file out empties it.
    save(&ctx, &m, json!({"body":"","updatedAt":LATER}));
    assert!(read(&ctx, &m).is_null());
}

#[test]
fn a_file_list_that_cannot_be_read_costs_the_files_and_never_the_words() {
    let (_t, ctx, m) = project();
    let mut no_id = file("att_1");
    no_id["id"] = json!("");
    for bad in [json!("text"), json!([no_id]), json!([{"id":"att_1"}]), json!(vec![file("att_1"); 65])] {
        let saved = save(&ctx, &m, json!({"body":"words","updatedAt":AT,"attachments":bad,"removedAttachments":{"batchId":"b1"}}));
        assert_eq!(saved["composerDrafts"]["conv_1"]["body"], "words");
        assert!(saved["composerDrafts"]["conv_1"].get("attachments").is_none());
        assert!(saved["composerDrafts"]["conv_1"].get("removedAttachments").is_none());
    }
}

#[test]
fn the_files_of_a_draft_do_not_expire_while_its_conversation_is_there() {
    let (_t, ctx, m) = project();
    save(&ctx, &m, json!({"body":"","updatedAt":AT,"attachments":[file("att_1"), file("att_2")],"removedAttachments":{"batchId":"b1","ids":["att_0"]}}));
    assert_eq!(unsent(&ctx, &m).unwrap(), ["att_1", "att_2"]);
    let deletions = ctx.metadata_root(&m).unwrap().join(".creator/archive-deletions.json");
    std::fs::write(&deletions, json!([{"conversationId":"conv_1"}]).to_string()).unwrap();
    assert!(unsent(&ctx, &m).unwrap().is_empty());
    // Nothing expires on a list of deletions that cannot be read.
    std::fs::write(&deletions, "{").unwrap();
    assert!(unsent(&ctx, &m).is_none());
}
