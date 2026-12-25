//! A message that did not get through waits in the project's drafts file, beside its conversation's
//! draft and never in it. It is read back whole after a restart and leaves with Delete chat.
use codevalanche_projects::{studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

const AT: &str = "2026-12-23T10:00:00.000Z";
const UNSENT: &str = "conv_1#unsent:lost-follow-up-1";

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
fn save(ctx: &ProjectsContext, m: &Value, key: &str, draft: Value) -> codevalanche_projects::ProjectsResult<Value> {
    studio::handle(ctx, m, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":key,"composerDraft":draft}))
}
fn drafts(ctx: &ProjectsContext, m: &Value) -> Value {
    studio::handle(ctx, m, "GET", "studio-ui-state", &BTreeMap::new(), &Value::Null).unwrap()["composerDrafts"].clone()
}
#[test]
fn waiting_edit_is_private_to_the_exact_project_context_and_removed_with_the_chat() {
    let (_t, ctx, m) = project();
    let key = format!("conv_1#queue-edit:{}", "a".repeat(64));
    let query = BTreeMap::from([("conversationId".to_string(), key.clone())]);
    let read = |who: &ProjectsContext| {
        studio::handle(who, &m, "GET", "studio-ui-state", &query, &Value::Null).unwrap()["composerDrafts"].clone()
    };
    save(&ctx, &m, "conv_1", json!({"body":"C","updatedAt":AT})).unwrap();
    let edited = json!({"body":"EDITAT-4","updatedAt":AT,"mode":"queue-edit","workspaceRevision":"a".repeat(64)});
    let stored = save(&ctx, &m, &key, edited.clone()).unwrap();
    assert_eq!(stored["composerDrafts"][&key]["body"], "EDITAT-4");
    let retry = json!({"conversationId":key,"composerDraft":edited,"expectedDraftRevision":null});
    let repeated = studio::handle(&ctx, &m, "PATCH", "studio-ui-state", &BTreeMap::new(), &retry).unwrap();
    assert_eq!(repeated["composerDrafts"][&key]["body"], "EDITAT-4");
    assert_eq!(read(&ctx)[&key]["body"], "EDITAT-4");
    assert_eq!(read(&ctx)["conv_1"]["body"], "C");
    let mut other = ctx.clone();
    other.profile_dir = ctx.profile_dir.join("other");
    assert!(read(&other).get(&key).is_none());
    assert!(!drafts(&ctx, &m).to_string().contains("EDITAT-4"));
    let general = save(&ctx, &m, "conv_2", json!({"body":"safe","updatedAt":AT})).unwrap();
    assert!(!general.to_string().contains("EDITAT-4"));
    assert_eq!(studio::ui::forget(&ctx, &m, &["conv_1"]).unwrap(), 2);
    assert!(read(&ctx).get(&key).is_none());
    assert_eq!(read(&ctx)["conv_2"]["body"], "safe");
    let file = ctx.metadata_root(&m).unwrap().join(".creator/studio-ui-state.json");
    assert!(!std::fs::read_to_string(file).unwrap().contains("EDITAT-4"));
}

fn message() -> Value {
    json!({"sentMessage":"message A","reason":"queue_not_empty","attachments":[{"id":"att_1","batchId":"b1"}]})
}

#[test]
fn an_edit_copy_prepared_from_absence_cannot_reverse_a_later_clear() {
    let (_t, ctx, m) = project();
    let key = format!("conv_1#queue-edit:{}", "b".repeat(64));
    let query = BTreeMap::from([("conversationId".to_owned(), key.clone())]);
    let read = || studio::handle(&ctx, &m, "GET", "studio-ui-state", &query, &Value::Null).unwrap();
    let patch = |body: &str, at: &str, expected: &Value| {
        let request = json!({"conversationId":key,"expectedDraftRevision":expected,
            "composerDraft":{"body":body,"mode":"queue-edit","workspaceRevision":"b".repeat(64),"updatedAt":at}});
        studio::handle(&ctx, &m, "PATCH", "studio-ui-state", &BTreeMap::new(), &request)
    };
    let initial = read();
    assert!(initial["draftRevision"].is_null());
    let saved = patch("NEWER-X", AT, &initial["draftRevision"]).unwrap();
    let cleared = patch("", "2026-12-23T10:01:00.000Z", &saved["draftRevision"]).unwrap();
    assert!(cleared["draftRevision"].as_str().unwrap().starts_with("clear:"));
    // A replay of the actual clear is valid. A different write based on the older absence is not.
    let replay = patch("", "2026-12-23T10:01:00.000Z", &saved["draftRevision"]).unwrap();
    assert_eq!(replay["draftRevision"], cleared["draftRevision"]);
    let refused = patch("EDITAT-4", "2026-12-23T10:02:00.000Z", &initial["draftRevision"]).unwrap_err();
    assert_eq!(refused.status, 409);
    assert_eq!(refused.code, "studio_composer_draft_conflict");
    let last = read();
    assert_eq!(last["draftRevision"], cleared["draftRevision"]);
    assert!(last["composerDrafts"].get(&key).is_none());
}

#[test]
fn an_unreadable_edit_is_not_an_empty_reservation() {
    let (_t, ctx, m) = project();
    let key = format!("conv_1#queue-edit:{}", "c".repeat(64));
    let query = BTreeMap::from([("conversationId".to_owned(), key.clone())]);
    let read = || studio::handle(&ctx, &m, "GET", "studio-ui-state", &query, &Value::Null);
    let valid = json!({"body":"my correction","mode":"queue-edit","workspaceRevision":"c".repeat(64),"updatedAt":AT});
    save(&ctx, &m, &key, valid.clone()).unwrap();
    let path = ctx.metadata_root(&m).unwrap().join(".creator/studio-ui-state.json");
    let bytes = std::fs::read(&path).unwrap();
    let mut broken: Value = serde_json::from_slice(&bytes).unwrap();
    let stored = broken["composerDrafts"].as_object_mut().unwrap().values_mut().next().unwrap();
    stored["body"] = json!(123);
    for unreadable in [b"{".to_vec(), serde_json::to_vec(&broken).unwrap()] {
        std::fs::write(&path, &unreadable).unwrap();
        let refused = read().unwrap_err();
        assert_eq!(refused.status, 409);
        assert_eq!(refused.code, "waiting_edit_read_failed");
        assert_eq!(refused.message, "waiting_edit_read_failed");
        assert_eq!(std::fs::read(&path).unwrap(), unreadable);
        let refused = save(&ctx, &m, &key, valid.clone()).unwrap_err();
        assert_eq!(refused.status, 409);
        assert_eq!(refused.code, "waiting_edit_read_failed");
        assert_eq!(refused.message, "waiting_edit_read_failed");
        assert_eq!(std::fs::read(&path).unwrap(), unreadable);
    }
    std::fs::write(&path, &bytes).unwrap();
    assert_eq!(read().unwrap()["composerDrafts"][&key]["body"], "my correction");
}

#[test]
fn an_unsent_message_is_read_back_whole_beside_the_draft() {
    let (_t, ctx, m) = project();
    save(&ctx, &m, "conv_1", json!({"body":"text B","updatedAt":AT})).unwrap();
    save(&ctx, &m, UNSENT, json!({"body":"message A","updatedAt":AT,"unsentMessage":message()})).unwrap();
    let read = drafts(&ctx, &m);
    assert_eq!(read["conv_1"]["body"], "text B");
    assert!(read["conv_1"].get("unsentMessage").is_none());
    assert_eq!(read[UNSENT]["body"], "message A");
    assert_eq!(read[UNSENT]["unsentMessage"], message());
}

#[test]
fn delete_chat_takes_its_unsent_messages_and_leaves_the_others() {
    let (_t, ctx, m) = project();
    for key in ["conv_1", UNSENT, "conv_10#unsent:x"] {
        save(&ctx, &m, key, json!({"body":format!("words of {key}"),"updatedAt":AT})).unwrap();
    }
    assert_eq!(studio::ui::forget(&ctx, &m, &["conv_1"]).unwrap(), 2);
    let read = drafts(&ctx, &m);
    assert_eq!(read.as_object().unwrap().keys().collect::<Vec<_>>(), ["conv_10#unsent:x"]);
    let file = ctx.metadata_root(&m).unwrap().join(".creator/studio-ui-state.json");
    assert!(!std::fs::read_to_string(file).unwrap().contains("words of conv_1#"));
    // A save still on its way when the chat was deleted does not bring it back.
    save(&ctx, &m, UNSENT, json!({"body":"message A","updatedAt":AT})).unwrap();
    assert!(drafts(&ctx, &m).get(UNSENT).is_none());
}

#[test]
fn a_deleted_chat_never_shows_or_takes_an_unsent_message() {
    let (_t, ctx, m) = project();
    save(&ctx, &m, UNSENT, json!({"body":"message A","updatedAt":AT})).unwrap();
    let meta = ctx.metadata_root(&m).unwrap().join(".creator/archive-deletions.json");
    std::fs::write(meta, json!([{"conversationId":"conv_1"}]).to_string()).unwrap();
    assert!(drafts(&ctx, &m).get(UNSENT).is_none());
    save(&ctx, &m, "conv_1#unsent:late", json!({"body":"late","updatedAt":"2026-12-23T10:30:00.000Z"})).unwrap();
    assert_eq!(drafts(&ctx, &m), json!({}));
}

#[test]
fn a_message_that_is_not_an_object_or_is_too_large_is_refused_whole() {
    let (_t, ctx, m) = project();
    for bad in [json!("text"), json!({"sentMessage":"x".repeat(600 * 1024)})] {
        assert_eq!(save(&ctx, &m, UNSENT, json!({"body":"a","updatedAt":AT,"unsentMessage":bad})).unwrap_err().code, "invalid_request");
    }
}

mod waiting_edit_move {
    use super::*;
    use codevalanche_projects::ProjectsResult;

    const LATER: &str = "2026-12-23T10:01:00.000Z";
    const LAST: &str = "2026-12-23T10:02:00.000Z";

    fn key(letter: &str) -> String {
        format!("conv_1#queue-edit:{}", letter.repeat(64))
    }

    fn edit(letter: &str, body: &str, at: &str) -> Value {
        let mode = if body.starts_with('=') { "queue-edit-blank" } else { "queue-edit" };
        json!({"body":body,"updatedAt":at,"mode":mode,"workspaceRevision":letter.repeat(64)})
    }

    fn request(rev: &Value, text: &str) -> Value {
        json!({
            "conversationId":key("b"),"expectedDraftRevision":null,
            "composerDraft":edit("b", text, LATER),
            "moveWaitingEditFrom":{"conversationId":key("a"),"expectedDraftRevision":rev}
        })
    }

    fn patch(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
        studio::handle(ctx, m, "PATCH", "studio-ui-state", &BTreeMap::new(), body)
    }

    fn get(ctx: &ProjectsContext, m: &Value, id: &str) -> Value {
        let q = BTreeMap::from([("conversationId".to_owned(), id.to_owned())]);
        studio::handle(ctx, m, "GET", "studio-ui-state", &q, &Value::Null).unwrap()
    }

    fn root(ctx: &ProjectsContext, m: &Value) -> PathBuf {
        ctx.metadata_root(m).unwrap().join(".creator")
    }

    fn bytes(ctx: &ProjectsContext, m: &Value) -> [Option<Vec<u8>>; 3] {
        let dir = root(ctx, m);
        ["state", "choices", "publication"].map(|part| {
            let path = dir.join(format!("studio-ui-{part}.json"));
            if path.try_exists().unwrap() { Some(std::fs::read(path).unwrap()) } else { None }
        })
    }

    fn refused(ctx: &ProjectsContext, m: &Value, body: &Value, code: &str) {
        let before = bytes(ctx, m);
        let err = patch(ctx, m, body).unwrap_err();
        assert_eq!(err.code, code);
        assert_eq!(err.status, if code == "invalid_request" { 400 } else { 409 });
        assert_eq!(bytes(ctx, m), before);
    }

    const CONFLICT: &str = "studio_composer_draft_conflict";

    #[test]
    fn exact_transfer_survives_lost_receipt_and_late_writes() {
        for text in ["  a correction\n", "=", "=  \t\n"] {
            let (_t, ctx, m) = project();
            let (a, b) = (key("a"), key("b"));
            save(&ctx, &m, "conv_1", json!({"body":"ordinary","updatedAt":AT})).unwrap();
            assert!(get(&ctx, &m, "conv_1").get("waitingEditMove").is_none());
            assert_eq!(get(&ctx, &m, &b)["waitingEditMove"], true);
            let original = save(&ctx, &m, &a, edit("a", text, AT)).unwrap();
            assert!(original.get("waitingEditMoved").is_none());
            let rev = &original["draftRevision"];
            let body = request(rev, text);
            let moved = patch(&ctx, &m, &body).unwrap();
            assert_eq!(moved["waitingEditMoved"], true);
            assert_eq!(moved["composerDrafts"][&b]["body"], text);
            assert_eq!(moved["composerDrafts"][&b]["mode"], body["composerDraft"]["mode"]);
            assert_eq!(moved["composerDrafts"][&b]["workspaceRevision"], "b".repeat(64));
            assert_eq!(moved["composerDrafts"][&b]["updatedAt"], LATER);
            assert!(moved["composerDrafts"].get(&a).is_none());
            assert_ne!(moved["draftRevision"], *rev);
            assert!(moved["draftRevision"].as_str().unwrap().starts_with("draft:"));
            let reopened = ctx.clone();
            refused(&reopened, &m, &body, CONFLICT);
            let source = get(&reopened, &m, &a);
            let target = get(&reopened, &m, &b);
            assert!(source["draftRevision"].as_str().unwrap().starts_with("clear:"));
            assert!(source["composerDrafts"].get(&a).is_none());
            assert!(source["composerDrafts"].get(&b).is_none());
            assert_eq!(target["draftRevision"], moved["draftRevision"]);
            assert_eq!(target["composerDrafts"], moved["composerDrafts"]);
            assert_eq!(drafts(&ctx, &m)["conv_1"]["body"], "ordinary");
            assert_eq!(drafts(&ctx, &m).as_object().unwrap().len(), 1);
            let mut late = json!({"conversationId":a,"composerDraft":edit("a","late",LAST)});
            refused(&ctx, &m, &late, CONFLICT);
            for expected in [rev, &Value::Null, &source["draftRevision"]] {
                late["expectedDraftRevision"] = expected.clone();
                refused(&ctx, &m, &late, CONFLICT);
            }
            assert_eq!(get(&ctx, &m, &b), target);
        }
    }

    #[test]
    fn new_writer_wins_before_transfer_and_only_latest_text_can_move() {
        let (_t, ctx, m) = project();
        let a = key("a");
        let first = save(&ctx, &m, &a, edit("a","first",AT)).unwrap();
        let stale = request(&first["draftRevision"], "first");
        let second = patch(&ctx, &m, &json!({
            "conversationId":a, "composerDraft":edit("a","second",LATER),
            "expectedDraftRevision":first["draftRevision"]
        })).unwrap();
        assert_ne!(first["draftRevision"], second["draftRevision"]);
        refused(&ctx, &m, &stale, CONFLICT);
        refused(&ctx, &m, &request(&second["draftRevision"], "first"), CONFLICT);
        assert_eq!(get(&ctx, &m, &a)["composerDrafts"][&a]["body"], "second");
        assert!(get(&ctx, &m, &key("b"))["draftRevision"].is_null());
        let mut next = request(&second["draftRevision"], "second");
        next["composerDraft"]["updatedAt"] = json!(LAST);
        let reply = patch(&ctx, &m, &next).unwrap();
        assert_eq!(reply["composerDrafts"][key("b")]["body"], "second");
        assert_eq!(reply["waitingEditMoved"], true);
    }

    #[test]
    fn absent_or_cleared_source_and_nonempty_destination_never_move() {
        for boundary in ["absent", "source-clear", "occupied", "same-value", "destination-clear"] {
            let (_t, ctx, m) = project();
            let (a, b) = (key("a"), key("b"));
            let observed = if boundary == "absent" {
                json!({"draftRevision":format!("draft:{}", "0".repeat(64))})
            } else {
                save(&ctx, &m, &a, edit("a","old",AT)).unwrap()
            };
            let body = request(&observed["draftRevision"], "old");
            match boundary {
                "source-clear" => { save(&ctx, &m, &a, Value::Null).unwrap(); }
                "destination-clear" => { save(&ctx, &m, &b, Value::Null).unwrap(); }
                "occupied" => { save(&ctx, &m, &b, edit("b","other",AT)).unwrap(); }
                "same-value" => { save(&ctx, &m, &b, body["composerDraft"].clone()).unwrap(); }
                _ => {}
            }
            refused(&ctx, &m, &body, CONFLICT);
        }
    }

    #[test]
    fn independent_null_clear_obeys_both_orders_without_retiring_the_next_slot() {
        for prior_write in [false, true] {
            let (_t, ctx, m) = project();
            let a = key("a");
            let retire = json!({"conversationId":a,"composerDraft":{"body":"","updatedAt":LATER},"expectedDraftRevision":null});
            let write = json!({"conversationId":a,"composerDraft":edit("a","late",LAST),"expectedDraftRevision":null});
            if prior_write {
                patch(&ctx, &m, &write).unwrap();
                refused(&ctx, &m, &retire, CONFLICT);
                assert_eq!(get(&ctx, &m, &a)["composerDrafts"][&a]["body"], "late");
            } else {
                let clear = patch(&ctx, &m, &retire).unwrap();
                assert!(clear["draftRevision"].as_str().unwrap().starts_with("clear:"));
                assert_eq!(patch(&ctx, &m, &retire).unwrap(), clear);
                refused(&ctx, &m, &write, CONFLICT);
                let mut ordinary = retire.clone();
                ordinary["conversationId"] = json!("conv_1");
                patch(&ctx, &m, &ordinary).unwrap();
                ordinary["composerDraft"] = json!({"body":"new","updatedAt":LAST});
                assert_eq!(patch(&ctx, &m, &ordinary).unwrap()["composerDrafts"]["conv_1"]["body"], "new");
            }
            assert!(get(&ctx, &m, &key("b"))["draftRevision"].is_null());
        }
    }

    #[test]
    fn exact_context_and_two_valid_edit_keys_in_one_conversation_are_required() {
        let (_t, ctx, m) = project();
        let initial = save(&ctx, &m, &key("a"), edit("a","old",AT)).unwrap();
        let body = request(&initial["draftRevision"], "old");
        let bad = |mut v: Value| {
            refused(&ctx, &m, &v, "invalid_request");
            v["composerDraft"] = Value::Null;
            refused(&ctx, &m, &v, "invalid_request");
        };
        for key_name in ["conv_1".to_owned(), "conv_1#unsent:x".into(), "conv_1#queue-edit:x".into(),
            key("b").replace("conv_1","conv_2"), key("b").replace("conv_1","conv_1#nested")] {
            let mut v = body.clone();
            v["conversationId"] = json!(key_name);
            bad(v);
            let mut v = body.clone();
            v["moveWaitingEditFrom"]["conversationId"] = json!(key_name);
            bad(v);
        }
        let mut v = body.clone();
        v["moveWaitingEditFrom"]["conversationId"] = json!(key("b"));
        bad(v);
        let mut v = body.clone();
        v["moveWaitingEditFrom"]["expectedDraftRevision"] = Value::Null;
        bad(v);
        let mut v = body.clone();
        v["composerDraft"]["workspaceRevision"] = json!("c".repeat(64));
        bad(v);
        let mut v = body.clone();
        v["expectedDraftRevision"] = initial["draftRevision"].clone();
        bad(v);
        let mut v = body.clone();
        v.as_object_mut().unwrap().remove("expectedDraftRevision");
        bad(v);
        let mut v = body.clone();
        v["moveWaitingEditFrom"] = Value::Null;
        bad(v);
        let mut v = body.clone();
        v["composerDraft"]["mode"] = json!("chat");
        refused(&ctx, &m, &v, CONFLICT);
        let mut v = body.clone();
        v["composerDraft"]["references"] = json!(["different"]);
        refused(&ctx, &m, &v, CONFLICT);
        let mut other = ctx.clone();
        other.profile_dir = ctx.profile_dir.join("elsewhere");
        refused(&other, &m, &body, CONFLICT);
        assert!(get(&other, &m, &key("a"))["draftRevision"].is_null());
        let (_other_temp, independent, other_project) = project();
        refused(&independent, &other_project, &body, CONFLICT);
        assert_eq!(get(&ctx, &m, &key("a"))["draftRevision"], initial["draftRevision"]);
    }

    #[test]
    fn unreadable_source_or_destination_and_deleted_chat_refuse_before_publication() {
        let (_t, ctx, m) = project();
        let initial = save(&ctx, &m, &key("a"), edit("a","source",AT)).unwrap();
        let body = request(&initial["draftRevision"], "source");
        let dir = root(&ctx, &m);
        let path = dir.join("studio-ui-state.json");
        let original = std::fs::read(&path).unwrap();
        save(&ctx, &m, &key("b"), edit("b","target",AT)).unwrap();
        let both: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        for word in ["source","target"] {
            let mut damaged = both.clone();
            let entries = damaged["composerDrafts"].as_object_mut().unwrap();
            let entry = entries.values_mut().find(|row| row["body"] == word).unwrap();
            entry["body"] = json!(22);
            std::fs::write(&path, serde_json::to_vec(&damaged).unwrap()).unwrap();
            refused(&ctx, &m, &body, "waiting_edit_read_failed");
        }
        std::fs::write(&path, original).unwrap();
        std::fs::write(dir.join("archive-deletions.json"), br#"[{"conversationId":"conv_1"}]"#).unwrap();
        refused(&ctx, &m, &body, CONFLICT);
    }

    #[test]
    fn transfer_uses_final_size_budget_without_discarding_another_draft() {
        let (_t, ctx, m) = project();
        let initial = save(&ctx, &m, &key("a"), edit("a","old",AT)).unwrap();
        let path = root(&ctx, &m).join("studio-ui-state.json");
        let mut doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let filler = json!({"body":"x".repeat(110_000),"updatedAt":AT});
        for i in 0..40 { doc["composerDrafts"][format!("p{i}")] = filler.clone(); }
        let contents = serde_json::to_vec(&doc).unwrap();
        assert!(contents.len() > 4 * 1024 * 1024);
        std::fs::write(path, contents).unwrap();
        refused(&ctx, &m, &request(&initial["draftRevision"], "old"), "studio_composer_drafts_full");
    }

    #[test]
    fn a_recovered_publication_exposes_either_the_old_pair_or_the_new_pair() {
        use sha2::{Digest, Sha256};
        let (_t, ctx, m) = project();
        let initial = save(&ctx, &m, &key("a"), edit("a","old",AT)).unwrap();
        let body = request(&initial["draftRevision"], "old");
        let dir = root(&ctx, &m);
        let path = dir.join("studio-ui-state.json");
        let old = std::fs::read(&path).unwrap();
        let moved = patch(&ctx, &m, &body).unwrap();
        let new = std::fs::read(&path).unwrap();
        let pending = dir.join("studio-ui-publication.json");
        // Recreate the two restart points after replacement of the side file.
        let record = json!({"nextMainDigest":format!("{:x}", Sha256::digest(&new)), "previousSide":null});
        std::fs::write(&pending, serde_json::to_vec(&record).unwrap()).unwrap();
        std::fs::write(&path, old).unwrap();
        assert_eq!(get(&ctx, &m, &key("a"))["draftRevision"], initial["draftRevision"]);
        assert!(get(&ctx, &m, &key("b"))["draftRevision"].is_null());
        std::fs::write(&path, new).unwrap();
        let reopened = ctx.clone();
        assert!(get(&reopened, &m, &key("a"))["draftRevision"].as_str().unwrap().starts_with("clear:"));
        assert_eq!(get(&reopened, &m, &key("b"))["draftRevision"], moved["draftRevision"]);
        assert_eq!(patch(&reopened, &m, &body).unwrap_err().code, CONFLICT);
        assert!(!pending.exists());
        assert_eq!(get(&reopened, &m, &key("b"))["draftRevision"], moved["draftRevision"]);
    }
}
