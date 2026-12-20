//! C4 executes the original .27 reader and writer on the same project files as production .28.
//! The fixture is byte-for-byte src/studio_ui.rs at 4a5fd260c1.
use codevalanche_projects::{files, fs, studio, ProjectsContext, ProjectsError, ProjectsResult};
use codevalanche_projects::studio::validation;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

#[allow(dead_code)]
#[path = "rollback_27/studio_ui_writer_27.rs"]
mod writer_127;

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

/// C4: .27 writes an old draft; .28 opens it and saves "Automatic" in another conversation;
/// .27 reads the file and rewrites it with a draft of its own; .28 opens it again. Every text,
/// mode and effort comes back at every step. What .27 does with "Automatic" is its own reader's
/// rule: it keeps the text and reads the model as empty, and on its next save the file carries
/// that empty model; the agent and connection then come from the conversation's own saved
/// preference, which the Windows round trip .27 -> .28 -> .27 checks on the installer.
#[test]
fn c4_drafts_survive_a_return_to_the_original_127_and_back() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let old_write = |id: &str, value: Value| writer_127::handle(&ctx, &a, "PATCH",
        &json!({"conversationId": id, "composerDraft": value})).unwrap();
    let automatic = json!({"kind":"agent_default","connectionId":"cvconn_0123","driverId":"anthropic-cli","harnessId":"claude-code"});
    let patch = |c: &str, draft: Value| {
        studio::handle(&ctx, &a, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":c,"composerDraft":draft})).unwrap()
    };
    // .27 wrote an old draft (exact model), as its reader keeps it.
    let old = writer_127::draft(&json!({"body":"Ciornă din .27","modelId":"gpt-5","mode":"plan","updatedAt":"2026-12-03T00:00:01.000Z"})).unwrap();
    old_write("old", old.clone());
    // .28 saves "Automatic" with effort in another conversation.
    patch("auto", json!({"body":"Scrie cu „Automat”.","modelChoice":automatic,"reasoningEffort":"high","mode":"chat","updatedAt":"2026-12-03T00:00:02.000Z"}));
    // .27 reads the file .28 wrote.
    let in_127 = writer_127::read(&ctx, &a).unwrap();
    assert_eq!(in_127["composerDrafts"]["old"], old, "the old draft comes back to .27 exactly");
    let auto_127 = &in_127["composerDrafts"]["auto"];
    assert_eq!(auto_127["body"], "Scrie cu „Automat”.", ".27 keeps the words of an Automatic draft");
    assert_eq!((auto_127["mode"].as_str(), auto_127["reasoningEffort"].as_str()), (Some("chat"), Some("high")));
    assert_eq!(auto_127["modelId"], "", ".27 reads Automatic as an empty model (its own rule)");
    // .27 edits the old draft and saves a new one: its save rewrites every entry through its reader.
    let mut edited = in_127["composerDrafts"]["old"].clone();
    edited["body"] = json!("Ciornă din .27, modificată");
    edited["updatedAt"] = json!("2026-12-03T00:00:03.000Z");
    old_write("old", edited);
    old_write("new27", json!({"body":"Nouă în .27","modelId":"claude-opus-4","updatedAt":"2026-12-03T00:00:04.000Z"}));
    // .28 opens it again: every conversation's words, mode and model as .27 left them.
    let mut reopened = ctx.clone();
    reopened.now = "2026-12-03T02:00:00.000Z".into();
    let read = studio::handle(&reopened, &a, "GET", "studio-ui-state", &BTreeMap::new(), &json!({})).unwrap()["composerDrafts"].clone();
    assert_eq!(read["old"]["body"], "Ciornă din .27, modificată");
    assert_eq!((read["old"]["modelId"].as_str(), read["old"]["mode"].as_str()), (Some("gpt-5"), Some("plan")));
    assert_eq!(read["new27"]["body"], "Nouă în .27");
    assert_eq!(read["new27"]["modelId"], "claude-opus-4");
    assert_eq!(read["auto"]["body"], "Scrie cu „Automat”.");
    assert_eq!(read["auto"]["reasoningEffort"], "high");
    // Astra's audit (4 Dec): .27 wrote the Automatic draft back as an empty model when it saved
    // another conversation; .28 gives it back its choice and its connection.
    assert_eq!(read["auto"]["modelChoice"], automatic, "Automatic and its connection come back after .27");
    assert!(read["auto"].get("modelId").is_none(), "one form, never both: {}", read["auto"]);
    // .28 saves "Automatic" again: it is kept as the choice, not as an exact model.
    patch("auto", json!({"body":"Scrie cu „Automat”, din nou.","modelChoice":automatic,"updatedAt":"2026-12-03T03:00:00.000Z"}));
    let read = studio::handle(&reopened, &a, "GET", "studio-ui-state", &BTreeMap::new(), &json!({})).unwrap()["composerDrafts"].clone();
    assert_eq!(read["auto"]["modelChoice"], automatic);
    assert_eq!(read["old"]["body"], "Ciornă din .27, modificată", "another conversation's .27 edit stays");
}

/// Astra's reverification (4 Dec 2026): two Automatic drafts on two connections of the same kind;
/// in .27 the person edits the words of one of them without picking a model, picks a model for the
/// other, clears a third, and .27 rewrites the file. Back in .28: the edited draft requests its own
/// Automatic connection, the model picked in .27 stays, and the clear made in .28 before the trip
/// still refuses the old words.
#[test]
fn c4_an_unbound_127_edit_needs_its_conversation_choice_and_clears_survive_the_rewrite() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let old_write = |id: &str, value: Value| writer_127::handle(&ctx, &a, "PATCH",
        &json!({"conversationId": id, "composerDraft": value})).unwrap();
    let first = json!({"kind":"agent_default","connectionId":"cvconn_first","driverId":"anthropic-cli","harnessId":"claude-code"});
    let second = json!({"kind":"agent_default","connectionId":"cvconn_second","driverId":"anthropic-cli","harnessId":"claude-code"});
    let patch = |ctx: &ProjectsContext, c: &str, draft: Value| {
        studio::handle(ctx, &a, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":c,"composerDraft":draft})).unwrap()
    };
    patch(&ctx, "edited", json!({"body":"Prima","modelChoice":first,"updatedAt":"2026-12-03T00:00:01.000Z"}));
    patch(&ctx, "picked", json!({"body":"A doua","modelChoice":second,"updatedAt":"2026-12-03T00:00:02.000Z"}));
    patch(&ctx, "sent", json!({"body":"Trimis","modelId":"gpt-5","updatedAt":"2026-12-03T00:00:03.000Z"}));
    patch(&ctx, "sent", json!({"body":"","updatedAt":"2026-12-03T00:00:04.000Z"}));
    // .27 reads, edits "edited" (no model picked: still empty), picks a model for "picked", and
    // rewrites the file without the clear marks it does not keep.
    let in_127 = writer_127::read(&ctx, &a).unwrap();
    let mut edited = in_127["composerDrafts"]["edited"].clone();
    edited["body"] = json!("Prima, editată în .27");
    edited["updatedAt"] = json!("2026-12-03T00:00:05.000Z");
    old_write("edited", edited);
    let mut picked = in_127["composerDrafts"]["picked"].clone();
    picked["modelId"] = json!("claude-opus-4");
    picked["updatedAt"] = json!("2026-12-03T00:00:06.000Z");
    old_write("picked", picked);
    let mut back = ctx.clone();
    back.now = "2026-12-03T02:00:00.000Z".into();
    // The old words of the cleared conversation, sent late, do not come back.
    patch(&back, "sent", json!({"body":"Trimis","modelId":"gpt-5","updatedAt":"2026-12-03T00:00:03.000Z"}));
    let response = studio::handle(&back, &a, "GET", "studio-ui-state", &BTreeMap::new(), &json!({})).unwrap();
    let read = &response["composerDrafts"];
    assert_eq!(read["edited"]["body"], "Prima, editată în .27");
    assert_eq!(read["edited"]["modelId"], "", "the .27 writer makes a text edit and a new Automatic choice indistinguishable");
    assert_eq!(response["unresolvedDraftChoices"], json!(["edited"]), "the UI must ask for this conversation's own choice");
    assert_eq!(read["picked"]["modelId"], "claude-opus-4", "a model picked in .27 stays");
    assert!(read["picked"].get("modelChoice").is_none());
    assert!(read.get("sent").is_none(), "the clear made before the trip still holds");
}
