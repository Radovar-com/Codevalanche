//! Ș6 (28 Nov 2026), step 2 "several conversations": the words a person typed and did not send yet
//! live in one file per project, keyed by conversation. Conversations writing at the same time, in
//! the same project and in another one, keep their own words, and so does every other conversation
//! when one of them grows the file or carries an entry this build would not write.
use codevalanche_projects::{studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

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
fn save(ctx: &ProjectsContext, m: &Value, conversation: &str, body: &str, second: u32) -> Value {
    let at = format!("2026-11-28T{:02}:{:02}:{:02}.000Z", second / 3600, second / 60 % 60, second % 60);
    studio::handle(
        ctx,
        m,
        "PATCH",
        "studio-ui-state",
        &BTreeMap::new(),
        &json!({"conversationId":conversation,"composerDraft":{"body":body,"updatedAt":at}}),
    )
    .unwrap()
}
fn drafts(ctx: &ProjectsContext, m: &Value) -> Value {
    studio::handle(ctx, m, "GET", "studio-ui-state", &BTreeMap::new(), &Value::Null).unwrap()["composerDrafts"].clone()
}
fn bodies(v: &Value) -> BTreeMap<String, String> {
    v.as_object()
        .unwrap()
        .iter()
        .map(|(k, d)| (k.clone(), d["body"].as_str().unwrap().to_owned()))
        .collect()
}

#[test]
fn s6_three_conversations_typing_at_once_keep_their_own_words_after_reopening() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let b = project(&ctx, "project-b");
    let writers = [("a1", a.clone()), ("a2", a.clone()), ("b1", b.clone())]
        .into_iter()
        .map(|(c, m)| {
            let ctx = ctx.clone();
            std::thread::spawn(move || {
                for round in 1..=12u32 {
                    save(&ctx, &m, c, &format!("{c} words {round}"), round);
                }
            })
        })
        .collect::<Vec<_>>();
    for w in writers {
        w.join().unwrap();
    }
    let expected_a = BTreeMap::from([("a1".into(), "a1 words 12".into()), ("a2".into(), "a2 words 12".into())]);
    let expected_b = BTreeMap::from([("b1".into(), "b1 words 12".into())]);
    assert_eq!(bodies(&drafts(&ctx, &a)), expected_a);
    assert_eq!(bodies(&drafts(&ctx, &b)), expected_b);
    // Closing the app and opening it again: a new context reads the files from disk.
    let mut reopened = ctx.clone();
    reopened.now = "2026-11-28T01:00:00.000Z".into();
    assert_eq!(bodies(&drafts(&reopened, &a)), expected_a);
    assert_eq!(bodies(&drafts(&reopened, &b)), expected_b);
    // Sending in a1 clears only a1.
    studio::handle(&reopened, &a, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":"a1","composerDraft":null})).unwrap();
    assert_eq!(bodies(&drafts(&reopened, &a)), BTreeMap::from([("a2".into(), "a2 words 12".into())]));
    assert_eq!(bodies(&drafts(&reopened, &b)), expected_b);
}

fn try_save(ctx: &ProjectsContext, m: &Value, conversation: &str, body: &str, second: u32) -> Result<Value, codevalanche_projects::ProjectsError> {
    let at = format!("2026-11-28T{:02}:{:02}:{:02}.000Z", second / 3600, second / 60 % 60, second % 60);
    studio::handle(
        ctx,
        m,
        "PATCH",
        "studio-ui-state",
        &BTreeMap::new(),
        &json!({"conversationId":conversation,"composerDraft":{"body":body,"updatedAt":at}}),
    )
}
fn file_len(ctx: &ProjectsContext, m: &Value) -> u64 {
    std::fs::metadata(ctx.metadata_root(m).unwrap().join(".creator/studio-ui-state.json")).unwrap().len()
}
const BUDGET: u64 = 4 * 1024 * 1024;

/// Plan fundație A2 (3 Dec 2026): at the storage limit the words already saved stay. A save that
/// would carry the file past 4 MiB is refused whole, with its own answer, and no other
/// conversation's words are let go to make room.
#[test]
fn a2_long_drafts_past_the_size_limit_are_refused_and_every_saved_draft_stays() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let long = "l".repeat(110_000);
    let mut saved = BTreeMap::new();
    let mut refused = None;
    for i in 0..60u32 {
        let c = format!("c{i:02}");
        let body = format!("{c}:{long}");
        match try_save(&ctx, &a, &c, &body, i + 1) {
            Ok(_) => {
                saved.insert(c, body);
            }
            Err(e) => {
                refused = Some((c, e));
                break;
            }
        }
    }
    let (refused_id, error) = refused.expect("a save past 4 MiB is refused");
    assert_eq!((error.status, error.code.as_str()), (409, "studio_composer_drafts_full"));
    assert!(saved.len() >= 30, "the drafts below the limit were all saved");
    // Every identifier and every confirmed text, after closing and opening the project again.
    let mut reopened = ctx.clone();
    reopened.now = "2026-11-28T02:00:00.000Z".into();
    assert_eq!(bodies(&drafts(&reopened, &a)), saved);
    assert!(drafts(&reopened, &a).get(&refused_id).is_none());
    assert!(file_len(&ctx, &a) <= BUDGET);
    // The person frees room explicitly (sends or clears an older draft), then the refused one fits.
    let first = saved.keys().next().unwrap().clone();
    studio::handle(&reopened, &a, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":first,"composerDraft":null})).unwrap();
    saved.remove(&first);
    let body = format!("{refused_id}:{long}");
    try_save(&ctx, &a, &refused_id, &body, 3000).expect("after room is freed the save goes through");
    saved.insert(refused_id, body);
    assert_eq!(bodies(&drafts(&reopened, &a)), saved);
}

/// A2: just under, exactly at and just over 4 MiB, measured on the file itself.
#[test]
fn a2_the_size_limit_holds_exactly_at_four_mebibytes() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let long = "l".repeat(100_000);
    let mut second = 1;
    for i in 0..41u32 {
        try_save(&ctx, &a, &format!("c{i:02}"), &long, second).unwrap();
        second += 1;
    }
    // One more short entry measures what an entry costs beside its text.
    let before = file_len(&ctx, &a);
    try_save(&ctx, &a, "d00", "x", second).unwrap();
    second += 1;
    let overhead = file_len(&ctx, &a) - before - 1;
    let room = BUDGET - file_len(&ctx, &a);
    assert!(room > overhead, "the fixture leaves room for one more entry");
    let exact = "e".repeat((room - overhead) as usize);
    try_save(&ctx, &a, "d01", &exact, second).expect("a save that lands exactly on the limit is kept");
    second += 1;
    assert_eq!(file_len(&ctx, &a), BUDGET);
    let over = try_save(&ctx, &a, "d02", "y", second).unwrap_err();
    second += 1;
    assert_eq!(over.code, "studio_composer_drafts_full");
    assert_eq!(file_len(&ctx, &a), BUDGET, "a refused save writes nothing");
    // Every new durable clear costs bytes. A refused clear has no effect.
    let refused_at = second - 1;
    let clear = studio::handle(&ctx, &a, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":"never-either","composerDraft":null})).unwrap_err();
    assert_eq!((clear.status, clear.code.as_str()), (409, "studio_composer_drafts_full"));
    assert_eq!(try_save(&ctx, &a, "first-cleared", "", second).unwrap_err().status, 409);
    assert_eq!(file_len(&ctx, &a), BUDGET);
    // Shrinking a draft that is already saved, and emptying one, stay possible at the limit.
    try_save(&ctx, &a, "d01", "short now", second).expect("shrinking a saved draft is allowed");
    second += 1;
    assert!(file_len(&ctx, &a) < BUDGET);
    assert_eq!(drafts(&ctx, &a)["d01"]["body"], "short now");
    for conversation in ["first-cleared", "second-cleared"] {
        try_save(&ctx, &a, conversation, "", second).expect("clear fits after the deliberate shrink");
        second += 1;
    }
    // After a restart, the words refused before either clear, sent again now that there is room,
    // come back for neither conversation; every other draft is still there.
    let mut restarted = ctx.clone();
    restarted.now = "2026-11-28T03:00:00.000Z".into();
    for conversation in ["first-cleared", "second-cleared"] {
        try_save(&restarted, &a, conversation, "old words", refused_at).expect("an older save is answered");
        assert!(drafts(&restarted, &a).get(conversation).is_none(), "{conversation}: the clear at the limit still stops the older save");
    }
    assert_eq!(drafts(&restarted, &a).as_object().unwrap().len(), 43);
    let _ = second;
}

/// A2: the 251st draft is refused; the 250 already saved keep their identifiers and words.
#[test]
fn a2_the_251st_draft_is_refused_and_the_250_saved_drafts_stay() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let mut expected = BTreeMap::new();
    for i in 0..250u32 {
        let c = format!("c{i:03}");
        let body = format!("words of {c}");
        try_save(&ctx, &a, &c, &body, i + 1).unwrap();
        expected.insert(c, body);
    }
    let refused = try_save(&ctx, &a, "c250", "one too many", 300).unwrap_err();
    assert_eq!((refused.status, refused.code.as_str()), (409, "studio_composer_drafts_full"));
    let mut reopened = ctx.clone();
    reopened.now = "2026-11-28T02:00:00.000Z".into();
    assert_eq!(bodies(&drafts(&reopened, &a)), expected, "every saved draft is intact");
    // A saved draft can still be edited at the limit.
    try_save(&ctx, &a, "c000", "edited at the limit", 301).unwrap();
    expected.insert("c000".into(), "edited at the limit".into());
    assert_eq!(bodies(&drafts(&reopened, &a)), expected);
}

#[test]
fn every_acknowledged_clear_survives_restart_even_after_the_251st() {
    let (_temp, ctx) = context();
    let a = project(&ctx, "project-a");
    for index in 0..251 {
        try_save(&ctx, &a, &format!("clear-{index}"), "", index + 1).unwrap();
    }
    let mut reopened = ctx.clone();
    reopened.now = "2026-11-29T00:00:00.000Z".into();
    try_save(&reopened, &a, "clear-0", "late words", 0).unwrap();
    assert!(drafts(&reopened, &a).get("clear-0").is_none());
}

#[test]
fn two_window_edits_with_the_same_clock_do_not_overwrite_each_other() {
    let (_temp, ctx) = context();
    let a = project(&ctx, "project-a");
    try_save(&ctx, &a, "a", "first window", 15).unwrap();
    let stored = try_save(&ctx, &a, "a", "other window", 15).unwrap();
    assert_eq!(stored["composerDrafts"]["a"]["body"], "first window");
    assert_eq!(drafts(&ctx, &a)["a"]["body"], "first window");
}

#[test]
fn restoring_a_compact_legacy_choice_cannot_expand_a_full_primary_file() {
    let (_temp, ctx) = context();
    let project = project(&ctx, "project-a");
    let root = ctx.metadata_root(&project).unwrap().join(".creator");
    let path = root.join("studio-ui-state.json");
    let timestamp = "2026-11-28T00:00:01.000Z";
    let choice = json!({"kind":"agent_default","connectionId":"cvconn_test","driverId":"anthropic-cli","harnessId":"claude-code"});
    let row = |body: String| json!({"body":body,"modelId":"","reasoningEffort":null,"mode":"chat","references":[],"workspaceRevision":"","updatedAt":timestamp});
    let mut doc = json!({"schemaVersion":1,"workspaceId":"project-a","composerDrafts":{},"composerDraftClearedAt":{},"updatedAt":timestamp});
    for i in 0..41 {
        doc["composerDrafts"][format!("old{i}")] = row("a".repeat(100_000));
    }
    doc["composerDrafts"]["automatic"] = row("first".into());
    doc["composerDrafts"]["fill"] = row(String::new());
    let needed = BUDGET as usize - codevalanche_projects::fs::json_stringify(&doc, true).len() - 1;
    doc["composerDrafts"]["fill"]["body"] = json!("x".repeat(needed));
    codevalanche_projects::fs::write_json(&path, &doc).unwrap();
    codevalanche_projects::fs::write_json(&root.join("studio-ui-choices.json"),
        &json!({"automatic":{"modelChoice":choice,"updatedAt":timestamp}})).unwrap();
    assert_eq!(file_len(&ctx, &project), BUDGET);
    assert_eq!(drafts(&ctx,&project)["automatic"]["modelChoice"], choice, "the older sidecar format is readable");
    assert_eq!(try_save(&ctx, &project, "old0", &"b".repeat(100_000), 2).unwrap_err().status, 409);
    assert_eq!(file_len(&ctx, &project), BUDGET);
    try_save(&ctx, &project, "old0", "deliberately shortened", 3).unwrap();
    assert!(file_len(&ctx, &project) + std::fs::metadata(root.join("studio-ui-choices.json")).unwrap().len() <= BUDGET);
}

/// A readable older project over the byte limit may shrink.
#[test]
fn a2_a_file_past_the_limit_from_an_older_build_is_read_and_can_only_shrink() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let file = ctx.metadata_root(&a).unwrap().join(".creator/studio-ui-state.json");
    let mut doc = json!({"schemaVersion":1,"workspaceId":"project-a","composerDrafts":{},"composerDraftClearedAt":{},"updatedAt":"2026-11-28T00:00:00.000Z"});
    let mut expected = BTreeMap::new();
    for i in 0..45u32 {
        let c = format!("c{i:02}");
        let body = format!("{c}:{}", "o".repeat(100_000));
        doc["composerDrafts"][&c] = json!({"body":body,"modelId":"","reasoningEffort":null,"mode":"chat","references":[],"workspaceRevision":"","updatedAt":format!("2026-11-28T00:00:{i:02}.000Z")});
        expected.insert(c, body);
    }
    std::fs::write(&file, serde_json::to_vec_pretty(&doc).unwrap()).unwrap();
    assert!(file_len(&ctx, &a) > BUDGET);
    assert_eq!(bodies(&drafts(&ctx, &a)), expected, "the older file is read whole");
    let grown = try_save(&ctx, &a, "new", "more words", 100).unwrap_err();
    assert_eq!(grown.code, "studio_composer_drafts_full");
    assert_eq!(bodies(&drafts(&ctx, &a)), expected, "the refused save let nothing go");
    try_save(&ctx, &a, "c00", "c00 shortened", 101).expect("shrinking is allowed");
    expected.insert("c00".into(), "c00 shortened".into());
    assert_eq!(bodies(&drafts(&ctx, &a)), expected);
}

/// Plan fundație A3 (3 Dec 2026): "Automatic" survives a save and a reopen as the same choice,
/// next to an exact model and a draft written by an earlier build.
#[test]
fn a3_automatic_and_exact_model_choices_survive_reopening() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    let automatic = json!({"kind":"agent_default","connectionId":"cvconn_0123","driverId":"anthropic-cli","harnessId":"claude-code"});
    let patch = |c: &str, draft: Value| {
        studio::handle(&ctx, &a, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({"conversationId":c,"composerDraft":draft}))
    };
    let saved = patch("auto", json!({"body":"Scrie în română, cu „Automat”.","modelChoice":automatic,"reasoningEffort":"high","updatedAt":"2026-11-28T00:00:01.000Z"})).unwrap();
    assert_eq!(saved["composerDrafts"]["auto"]["modelChoice"], automatic);
    patch("exact", json!({"body":"Model exact","modelId":"claude-opus-4","updatedAt":"2026-11-28T00:00:02.000Z"})).unwrap();
    // A draft an earlier build wrote, straight on disk.
    let file = ctx.metadata_root(&a).unwrap().join(".creator/studio-ui-state.json");
    let mut doc: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    doc["composerDrafts"]["old"] = json!({"body":"Ciornă veche","modelId":"gpt-5","reasoningEffort":null,"mode":"chat","references":[],"workspaceRevision":"","updatedAt":"2026-11-28T00:00:03.000Z"});
    std::fs::write(&file, serde_json::to_vec(&doc).unwrap()).unwrap();
    let mut reopened = ctx.clone();
    reopened.now = "2026-11-28T02:00:00.000Z".into();
    let read = drafts(&reopened, &a);
    assert_eq!(read["auto"]["modelChoice"], automatic, "Automatic keeps its connection and agent");
    assert!(read["auto"].get("modelId").is_none(), "Automatic is not turned into an exact model");
    assert_eq!(read["auto"]["body"], "Scrie în română, cu „Automat”.");
    assert_eq!(read["auto"]["reasoningEffort"], "high");
    assert_eq!(read["exact"]["modelId"], "claude-opus-4");
    assert!(read["exact"].get("modelChoice").is_none());
    assert_eq!(read["old"]["modelId"], "gpt-5");
    assert_eq!(read["old"]["body"], "Ciornă veche");
    // A later save in another conversation rewrites the file and keeps all three.
    patch("other", json!({"body":"alta","modelId":"m","updatedAt":"2026-11-28T00:00:04.000Z"})).unwrap();
    let read = drafts(&reopened, &a);
    assert_eq!(read["auto"]["modelChoice"], automatic);
    assert_eq!(read["old"]["modelId"], "gpt-5");
    // A choice that names both an exact model and Automatic, or an unknown agent, is refused.
    let both = patch("bad", json!({"body":"x","modelId":"m","modelChoice":automatic,"updatedAt":"2026-11-28T00:00:05.000Z"})).unwrap_err();
    assert_eq!(both.status, 400);
    let unknown = patch("bad", json!({"body":"x","modelChoice":{"kind":"agent_default","connectionId":"c","driverId":"nobody","harnessId":"claude-code"},"updatedAt":"2026-11-28T00:00:05.000Z"})).unwrap_err();
    assert_eq!(unknown.status, 400);
}

#[test]
fn s6_one_entry_this_build_cannot_read_leaves_the_other_conversations_words() {
    let (_t, ctx) = context();
    let a = project(&ctx, "project-a");
    save(&ctx, &a, "a1", "first words", 1);
    save(&ctx, &a, "a2", "second words", 2);
    // A newer build allowed a longer body, or the file was edited by hand: one entry no longer
    // passes this build's checks.
    let file = ctx.metadata_root(&a).unwrap().join(".creator/studio-ui-state.json");
    let mut doc: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    doc["composerDrafts"]["a3"] = json!({"body":"x".repeat(130_000),"updatedAt":"2026-11-28T00:00:03.000Z"});
    std::fs::write(&file, serde_json::to_vec(&doc).unwrap()).unwrap();
    assert_eq!(
        bodies(&drafts(&ctx, &a)),
        BTreeMap::from([("a1".into(), "first words".into()), ("a2".into(), "second words".into())])
    );
    save(&ctx, &a, "a4", "fourth words", 4);
    assert_eq!(bodies(&drafts(&ctx, &a)).len(), 3, "a1, a2 and a4 are all still there");
}

#[test]
fn s6_one_unknown_git_setting_leaves_the_project_s_other_git_settings() {
    let (_temp, ctx) = context();
    let project = project(&ctx, "project-a");
    let file = ctx.metadata_root(&project).unwrap().join(".creator/git-settings.json");
    codevalanche_projects::fs::write_json(
        &file,
        &json!({
            "schemaVersion": 1,
            "workspaceId": "project-a",
            "updatedAt": "2026-11-28T00:00:00.000Z",
            "overrides": {
                "branchPrefix": "project-fixture",
                "createDraftPullRequests": true,
                "settingFromANewerBuild": "unsupported",
                "watchInstructions": "x".repeat(4001)
            }
        }),
    )
    .unwrap();

    let read = codevalanche_projects::git::settings(&ctx, &project).unwrap();
    assert_eq!(
        read["overrides"],
        json!({"branchPrefix": "project-fixture", "createDraftPullRequests": true}),
    );
    let saved = codevalanche_projects::git::handle(
        &ctx,
        &project,
        "POST",
        "git",
        &BTreeMap::new(),
        &json!({"surface": "git_settings", "patch": {"pullRequestMergeMethod": "squash"}}),
    )
    .unwrap();
    let reopened = codevalanche_projects::git::settings(&ctx, &project).unwrap();
    assert_eq!(saved["settings"], reopened);
    assert_eq!(
        reopened["overrides"],
        json!({
            "branchPrefix": "project-fixture",
            "createDraftPullRequests": true,
            "pullRequestMergeMethod": "squash"
        }),
    );
}

#[test]
fn s6_an_unreadable_trust_file_is_kept_beside_before_the_next_answer_is_written() {
    use codevalanche_projects::claude_trust;

    let (temp, _ctx) = context();
    let data = temp.path().join("user-data");
    let (first, second) = (temp.path().join("first"), temp.path().join("second"));
    for dir in [&data, &first, &second] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let file = data.join(claude_trust::FILE_NAME);
    let put = |folder: &std::path::Path, trusted, at| {
        claude_trust::route(
            "PUT",
            Ok(folder.to_str().unwrap().to_owned()),
            Some(&json!({"trusted": trusted})),
            data.to_str(),
            at,
        )
    };
    assert_eq!(put(&first, true, "2026-11-28T00:00:00.000Z").0, 200);
    let intact = std::fs::read(&file).unwrap();
    let mut broken = intact[..intact.len() / 2].to_vec();
    broken.push(0xff);
    std::fs::write(&file, &broken).unwrap();

    let response = put(&second, true, "2026-11-28T00:01:00.000Z");
    assert_eq!(response.0, 200, "{response:?}");
    let kept: Vec<_> = std::fs::read_dir(&data)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.file_name().unwrap().to_string_lossy().contains(".unreadable-"))
        .collect();
    assert_eq!(kept.len(), 1);
    assert_eq!(std::fs::read(&kept[0]).unwrap(), broken);
    let (_, current, _) = claude_trust::route(
        "GET",
        Ok(second.to_str().unwrap().to_owned()),
        None,
        data.to_str(),
        "2026-11-28T00:01:00.000Z",
    );
    assert_eq!(current["state"], "trusted");

    assert_eq!(put(&first, false, "2026-11-28T00:02:00.000Z").0, 200);
    assert_eq!(std::fs::read_dir(&data).unwrap().count(), 2);

    // Repeating the same recovery can reuse the previously preserved bytes.
    std::fs::write(&file, &broken).unwrap();
    assert_eq!(put(&second, true, "2026-11-28T00:03:00.000Z").0, 200);
    assert_eq!(std::fs::read_dir(&data).unwrap().count(), 2);
}

#[test]
fn s6_a_refused_claude_trust_backup_leaves_the_original_bytes() {
    use codevalanche_projects::{claude_trust, snapshots};

    let (temp, _ctx) = context();
    let data = temp.path().join("user-data");
    let project = temp.path().join("project");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    let file = data.join(claude_trust::FILE_NAME);
    let broken = b"{broken fixture";
    std::fs::write(&file, broken).unwrap();
    let digest = snapshots::sha256(broken);
    let aside = data.join(format!("{}.unreadable-{digest}", claude_trust::FILE_NAME));
    let sentinel = b"existing fixture at backup name";
    std::fs::write(&aside, sentinel).unwrap();

    let (status, response, _) = claude_trust::route(
        "PUT",
        Ok(project.to_str().unwrap().to_owned()),
        Some(&json!({"trusted": true})),
        data.to_str(),
        "2026-11-28T00:00:00.000Z",
    );
    assert_eq!(status, 409);
    assert_eq!(response["error"], "claude_project_trust_persist_failed");
    assert_eq!(std::fs::read(&file).unwrap(), broken.as_slice());
    assert_eq!(std::fs::read(&aside).unwrap(), sentinel.as_slice());
}

#[test]
fn two_windows_that_opened_the_same_revision_cannot_replace_each_others_text_or_clear() {
    let (_temp, ctx) = context();
    let project = project(&ctx, "two-windows");
    let query = BTreeMap::from([("conversationId".into(), "chat".into())]);
    let read = || studio::handle(&ctx, &project, "GET", "studio-ui-state", &query, &Value::Null).unwrap();
    let write = |base: Value, text: &str, second: u8| studio::handle(&ctx, &project, "PATCH", "studio-ui-state", &BTreeMap::new(),
        &json!({"conversationId":"chat","expectedDraftRevision":base,"composerDraft":{"body":text,"updatedAt":format!("2026-11-28T01:00:{second:02}.000Z")}}));
    let initial = read()["draftRevision"].clone();
    let first = write(initial.clone(), "A saved first", 1).unwrap();
    assert_eq!(write(initial.clone(), "A saved first", 1).unwrap()["draftRevision"], first["draftRevision"], "lost ACK");
    for text in ["B edited later", ""] {
        let refusal = write(initial.clone(), text, 2).unwrap_err();
        assert_eq!(refusal.status, 409);
        assert_eq!(refusal.code, "studio_composer_draft_conflict");
        let review = refusal.details.unwrap();
        assert_eq!(review["currentDraft"]["body"], "A saved first");
        assert_eq!(review["draftRevision"], first["draftRevision"]);
        assert_eq!(read()["composerDrafts"]["chat"]["body"], "A saved first");
    }
    let cleared = write(first["draftRevision"].clone(), "", 3).unwrap();
    assert!(cleared["draftRevision"].as_str().unwrap().starts_with("clear:"));
    assert_eq!(write(first["draftRevision"].clone(), "", 3).unwrap()["draftRevision"], cleared["draftRevision"], "lost clear ACK");
    assert_eq!(write(first["draftRevision"].clone(), "B edited after A cleared", 4).unwrap_err().status, 409);
    assert!(read()["composerDrafts"].get("chat").is_none());
    assert_eq!(write(cleared["draftRevision"].clone(), "B reviewed and kept", 5).unwrap()["composerDrafts"]["chat"]["body"], "B reviewed and kept");
}

/// A page that closes abruptly sends its last words while an earlier save of its own is still on
/// the way, and is not there to answer a refusal. Those words name no revision: the time of the
/// edit orders them, whichever arrives first, and an older text never replaces a newer one.
#[test]
fn the_last_words_of_a_closing_page_survive_its_own_earlier_save() {
    for (id, last_first, last) in [("in-order", false, "last words"), ("overtaken", true, "last words"), ("sent", false, ""), ("sent-overtaken", true, "")] {
        let (_temp, ctx) = context();
        let project = project(&ctx, id);
        let patch = |body: Value| studio::handle(&ctx, &project, "PATCH", "studio-ui-state", &BTreeMap::new(), &body);
        let base = save(&ctx, &project, "chat", "seen by the page", 1)["draftRevision"].clone();
        let earlier = json!({"conversationId":"chat","expectedDraftRevision":base,"composerDraft":{"body":"earlier save","updatedAt":"2026-11-28T00:00:02.000Z"}});
        let closing = json!({"conversationId":"chat","composerDraft":{"body":last,"updatedAt":"2026-11-28T00:00:03.000Z"}});
        if last_first {
            patch(closing).unwrap();
            // Late behind words it is refused; late behind a clear it is dropped.
            assert_eq!(patch(earlier).err().map(|e| e.status), Some(409));
        } else {
            patch(earlier).unwrap();
            patch(closing).unwrap();
        }
        assert_eq!(drafts(&ctx, &project)["chat"]["body"].as_str().unwrap_or(""), last, "{id}");
        // Words this page left behind before another window wrote do not win.
        save(&ctx, &project, "chat", "newer, from another window", 9);
        save(&ctx, &project, "chat", "older, from the closing page", 8);
        assert_eq!(drafts(&ctx, &project)["chat"]["body"], "newer, from another window");
    }
}

#[test]
fn clearing_a_conversation_that_holds_no_draft_is_never_a_conflict() {
    // Maintainer, 1.1.78: every quit after a Send asked "open in another window" with Saved: None and
    // Unsaved: None. The Send's clear carried an older revision than the store's own clear.
    let (_temp, ctx) = context();
    let project = project(&ctx, "empty-clear");
    let query = BTreeMap::from([("conversationId".into(), "chat".into())]);
    let read = || studio::handle(&ctx, &project, "GET", "studio-ui-state", &query, &Value::Null).unwrap();
    let write = |base: Value, text: &str, second: u8| studio::handle(&ctx, &project, "PATCH", "studio-ui-state", &BTreeMap::new(),
        &json!({"conversationId":"chat","expectedDraftRevision":base,"composerDraft":{"body":text,"updatedAt":format!("2026-11-28T02:00:{second:02}.000Z")}}));
    let initial = read()["draftRevision"].clone();
    let typed = write(initial.clone(), "sent soon", 1).unwrap();
    let cleared = write(typed["draftRevision"].clone(), "", 2).unwrap();
    let again = write(typed["draftRevision"].clone(), "", 3).unwrap();
    assert!(read()["composerDrafts"].get("chat").is_none());
    assert_ne!(again["draftRevision"], cleared["draftRevision"], "the later clear is recorded");
    let stale = write(initial, "", 4).unwrap();
    assert!(stale["draftRevision"].as_str().unwrap().starts_with("clear:"));
    // Text still needs the revision it was typed on.
    assert_eq!(write(typed["draftRevision"].clone(), "typed in the other window", 5).unwrap_err().status, 409);
}

#[test]
fn words_sent_from_a_page_that_saw_no_draft_are_kept_on_the_first_write_after_a_clear() {
    // Probe T03 (1.1.85.2): after a reload, the Send's immediate write carried no known revision
    // (or an older clear) while the store held only the previous Send's clear. It was refused 409,
    // the words waited for a second round trip, and a kill in between lost them. A store that
    // holds no draft has nothing such a write could overwrite.
    let (_temp, ctx) = context();
    let project = project(&ctx, "after-clear");
    let query = BTreeMap::from([("conversationId".into(), "chat".into())]);
    let read = || studio::handle(&ctx, &project, "GET", "studio-ui-state", &query, &Value::Null).unwrap();
    let write = |base: Value, text: &str, second: u8| studio::handle(&ctx, &project, "PATCH", "studio-ui-state", &BTreeMap::new(),
        &json!({"conversationId":"chat","expectedDraftRevision":base,"composerDraft":{"body":text,"updatedAt":format!("2026-11-28T03:00:{second:02}.000Z")}}));
    let typed = write(Value::Null, "first send", 1).unwrap();
    let older_clear = write(typed["draftRevision"].clone(), "", 2).unwrap()["draftRevision"].clone();
    write(older_clear.clone(), "second send", 3).unwrap();
    let current = read()["draftRevision"].clone();
    let newest_clear = write(current, "", 4).unwrap()["draftRevision"].clone();
    assert!(newest_clear.as_str().unwrap().starts_with("clear:") && newest_clear != older_clear);
    assert!(read()["composerDrafts"].get("chat").is_none());
    for (base, text, second) in [(Value::Null, "typed right after a reload", 5), (older_clear, "typed on an older clear", 16)] {
        if second == 16 {
            // The first pass cleared at :15. A delayed :06 save must not undo
            // that clear, even though a fresh :16 save from this page may pass.
            let before = read()["draftRevision"].clone();
            let late = write(base.clone(), text, 6).unwrap();
            assert!(late["composerDrafts"].get("chat").is_none());
            assert_eq!(late["draftRevision"], before);
            assert_eq!(read()["draftRevision"], before);
        }
        let saved = write(base, text, second).unwrap();
        assert_eq!(saved["composerDrafts"]["chat"]["body"], text);
        assert_eq!(read()["composerDrafts"]["chat"]["body"], text);
        let cleared = write(saved["draftRevision"].clone(), "", second + 10).unwrap();
        assert!(cleared["draftRevision"].as_str().unwrap().starts_with("clear:"));
    }
    // A page that saw a draft still has its text reviewed against a clear made since.
    let seen = write(read()["draftRevision"].clone(), "seen draft", 30).unwrap()["draftRevision"].clone();
    write(seen.clone(), "", 31).unwrap();
    assert_eq!(write(seen, "edited on the sent draft", 32).unwrap_err().status, 409);
}

#[cfg(windows)]
#[test]
fn locked_primary_or_sidecar_never_publishes_a_refused_clear_or_choice() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_temp, ctx) = context();
    let project = project(&ctx, "locks");
    let directory = ctx.metadata_root(&project).unwrap().join(".creator");
    let primary = directory.join("studio-ui-state.json");
    let side = directory.join("studio-ui-choices.json");
    let pending = directory.join("studio-ui-publication.json");
    let query = BTreeMap::from([("conversationId".into(), "chat".into())]);
    let read = || studio::handle(&ctx, &project, "GET", "studio-ui-state", &query, &Value::Null).unwrap();
    let write = |base: &Value, text: &str, connection: &str, second: u8| {
        studio::handle(&ctx, &project, "PATCH", "studio-ui-state", &BTreeMap::new(), &json!({
            "conversationId":"chat","expectedDraftRevision":base,
            "composerDraft":{"body":text, "modelChoice":{"kind":"agent_default","connectionId":connection,
                "driverId":"anthropic-cli","harnessId":"claude-code"},"updatedAt":format!("2026-11-28T00:00:{second:02}.000Z")}
        }))
    };
    write(&Value::Null, "saved words", "cvconn_A", 1).unwrap();
    let base = read()["draftRevision"].clone();
    let before = (std::fs::read(&primary).unwrap(), std::fs::read(&side).unwrap());
    for locked in [&primary, &side] {
        let handle = std::fs::OpenOptions::new().read(true).share_mode(1).open(locked).unwrap();
        for text in ["", "changed words"] {
            assert!(write(&base, text, "cvconn_B", 2).is_err(), "locked {locked:?} refused {text:?}");
            let current = read();
            assert_eq!(current["draftRevision"], base);
            assert_eq!(current["composerDrafts"]["chat"]["body"], "saved words");
            assert_eq!(current["composerDrafts"]["chat"]["modelChoice"]["connectionId"], "cvconn_A");
            assert_eq!(std::fs::read(&primary).unwrap(), before.0);
            assert_eq!(std::fs::read(&side).unwrap(), before.1);
            assert!(!pending.exists(), "ordinary refusal completed rollback");
        }
        drop(handle);
    }
    let restored = write(&base, "changed words", "cvconn_B", 2).unwrap();
    assert_eq!(restored["composerDrafts"]["chat"]["modelChoice"]["connectionId"], "cvconn_B");
    let bytes = (std::fs::read(&primary).unwrap(), std::fs::read(&side).unwrap());
    assert_eq!(write(&base, "changed words", "cvconn_B", 2).unwrap()["draftRevision"], restored["draftRevision"], "lost ACK");
    assert_eq!((std::fs::read(&primary).unwrap(), std::fs::read(&side).unwrap()), bytes, "a duplicate is read-only");
    let cleared = write(&restored["draftRevision"], "", "cvconn_B", 3).unwrap();
    assert!(cleared["composerDrafts"].get("chat").is_none());
    assert_eq!(write(&restored["draftRevision"], "", "cvconn_B", 3).unwrap()["draftRevision"], cleared["draftRevision"]);
}

#[test]
fn interrupted_publication_exposes_only_the_committed_pair_and_recovers_before_the_next_save() {
    use sha2::{Digest, Sha256};
    let (_temp, ctx) = context();
    let project = project(&ctx, "interrupted");
    let directory = ctx.metadata_root(&project).unwrap().join(".creator");
    let primary = directory.join("studio-ui-state.json");
    let side = directory.join("studio-ui-choices.json");
    let pending = directory.join("studio-ui-publication.json");
    save(&ctx, &project, "chat", "before", 1);
    let before = std::fs::read(&primary).unwrap();
    save(&ctx, &project, "chat", "", 2);
    let after = std::fs::read(&primary).unwrap();
    let record = json!({"nextMainDigest":format!("{:x}",Sha256::digest(&after)),"previousSide":null});
    // The process died after replacing the side and before replacing the primary.
    std::fs::write(&primary, &before).unwrap();
    codevalanche_projects::fs::write_json(&pending, &record).unwrap();
    assert!(side.is_file());
    assert_eq!(drafts(&ctx, &project)["chat"]["body"], "before", "incomplete clear has no effect");
    save(&ctx, &project, "other", "recover", 3);
    assert_eq!(drafts(&ctx, &project)["chat"]["body"], "before");
    assert!(!pending.exists() && !side.exists());
    // The primary published too but the process died before removing its witness.
    save(&ctx, &project, "chat", "", 4);
    let bytes = std::fs::read(&primary).unwrap();
    codevalanche_projects::fs::write_json(&pending, &json!({"nextMainDigest":format!("{:x}",Sha256::digest(&bytes)),"previousSide":null})).unwrap();
    assert!(drafts(&ctx, &project).get("chat").is_none());
    save(&ctx, &project, "another", "next", 5);
    assert!(drafts(&ctx, &project).get("chat").is_none());
    assert!(side.is_file() && !pending.exists());
}
