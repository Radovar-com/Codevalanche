//! Validate version selection, the browser-check snapshot and authenticated human lifecycle against real files.
use super::*;

#[test]
fn agent_revision_requires_the_current_base_even_when_a_person_edits_during_checks() {
    let f = Fixture::new();
    let first = f.publish("create", "one", &f.args()).unwrap();
    let id = first["page_id"].as_str().unwrap();
    let mut args = f.args();
    args["page_id"] = json!(id);
    disk::write(f.run_root.join("report.html"), "<h1>Agent</h1>").unwrap();
    let missing = f.publish("revise", "two", &args).unwrap_err();
    assert_eq!((missing.status, missing.code.as_str()), (409, "page_version_conflict"));
    assert!(missing.message.contains("codevalanche_page_read"));
    args["base_version"] = json!(1);
    let race = publish_checked(
        &f.ctx, &f.workspace, "chat", "codex", "revise", "two",
        &f.run_root, args.as_object().unwrap(), |s| {
            edit_version(&f.ctx, &f.workspace, id, 1, "person-001", "<h1>Person</h1>".into(),
                |html| Ok(json!({"ok":true,"bytes":html.len()})))?;
            Ok(json!({"bytes":s.len(),"ok":true}))
        }
    ).unwrap_err();
    assert_eq!(race.status, 409);
    assert!(race.message.contains("version 2"));
    assert_eq!(read(&f.ctx, &f.workspace, id).unwrap(), "<h1>Person</h1>");
    let stale = publish_checked(
        &f.ctx, &f.workspace, "chat", "codex", "revise", "two",
        &f.run_root, args.as_object().unwrap(), |_| panic!("already stale before browser check")
    ).unwrap_err();
    assert_eq!(stale.status, 409);
    args["base_version"] = json!(2);
    let receipt = f.publish("revise", "two", &args).unwrap();
    assert_eq!(receipt["version"], 3);
    assert_eq!(f.publish("revise", "two", &args).unwrap(), receipt);
    args["base_version"] = json!(3);
    assert_eq!(f.publish("revise", "two", &args).unwrap_err().status, 400);
}

#[test]
fn agent_revision_cannot_replace_a_pending_draft() {
    let f = Fixture::new();
    let first = f.publish("create", "one", &f.args()).unwrap();
    let id = first["page_id"].as_str().unwrap();
    let mut args = f.args();
    args["page_id"] = json!(id);
    args["base_version"] = json!(1);
    disk::write(f.run_root.join("report.html"), "<h1>Agent</h1>").unwrap();
    let error = publish_checked(
        &f.ctx, &f.workspace, "chat", "codex", "revise", "two",
        &f.run_root, args.as_object().unwrap(), |s| {
            write_draft(&f.ctx, &f.workspace, id, 1, "person-001", "<h1>Person</h1>".into())?;
            Ok(json!({"bytes":s.len(),"ok":true}))
        }
    ).unwrap_err();
    assert_eq!(error.code, "page_draft_active");
    assert_eq!(read_draft(&f.ctx, &f.workspace, id).unwrap().unwrap()["source"], "<h1>Person</h1>");
    assert_eq!(detail(&f.ctx, &f.workspace, id, None).unwrap()["version"], 1);
}

#[test]
fn agent_revision_rejects_malformed_bases_and_bases_on_creation() {
    let f = Fixture::new();
    let first = f.publish("create", "one", &f.args()).unwrap();
    let mut args = f.args();
    args["base_version"] = json!(1);
    assert_eq!(f.publish("create", "two", &args).unwrap_err().status, 400);
    args["page_id"] = first["page_id"].clone();
    for bad in [json!(0), json!(null), json!("1"), json!(-1), json!(2.5), json!(4294967296u64)] {
        args["base_version"] = bad;
        assert_eq!(f.publish("revise", "two", &args).unwrap_err().status, 400);
    }
}

#[test]
fn checked_bytes_and_version_history_survive_source_replacement_and_restart() {
    let f = Fixture::new();
    let mut args = f.args();
    let path = f.run_root.join("report.html");
    let first = publish_checked(
        &f.ctx,
        &f.workspace,
        "chat",
        "codex",
        "first",
        "one",
        &f.run_root,
        args.as_object().unwrap(),
        |html| {
            let checks =
                json!({"bytes":html.len(),"emptyBody":false,"ok":false,"scriptErrors":["example"]});
            disk::write(&path, "updated after check").unwrap();
            Ok(checks)
        },
    )
    .unwrap();
    let id = first["page_id"].as_str().unwrap();
    assert_eq!(first["checks"]["scriptErrors"], json!(["example"]));
    let replay = publish_checked(
        &f.ctx,
        &f.workspace,
        "chat",
        "codex",
        "first",
        "one",
        &f.run_root,
        args.as_object().unwrap(),
        |_| panic!("check repeated on retry"),
    )
    .unwrap();
    assert_eq!(first, replay);
    args["page_id"] = json!(id);
    args["base_version"] = json!(1);
    args["summary"] = json!("Updated headline");
    let next = publish_checked(
        &f.ctx,
        &f.workspace,
        "chat",
        "codex",
        "second",
        "two",
        &f.run_root,
        args.as_object().unwrap(),
        |s| Ok(json!({"bytes":s.len(),"emptyBody":false,"ok":true})),
    )
    .unwrap();
    assert_eq!(next["version"], 2);
    let old = detail(&f.ctx, &f.workspace, id, Some(1)).unwrap();
    assert_eq!(old["source"], "<script>1</script>");
    assert_eq!(old["version"], 1);
    assert_eq!(old["page"]["latestVersion"], 2);
    assert_eq!(old["page"]["versions"][0]["checks"], first["checks"]);
    assert_eq!(old["page"]["versions"][1]["summary"], "Updated headline");
    assert_eq!(old["page"]["createdByRunId"], "first");
    assert_eq!(
        read_version(&f.ctx, &f.workspace, id, None).unwrap(),
        "updated after check"
    );
    assert_eq!(
        read_version(&f.ctx, &f.workspace, id, Some(3))
            .unwrap_err()
            .status,
        404
    );
    args["base_version"] = json!(2);
    let empty = publish_checked(
        &f.ctx,
        &f.workspace,
        "chat",
        "codex",
        "third",
        "three",
        &f.run_root,
        args.as_object().unwrap(),
        |s| Ok(json!({"bytes":s.len(),"emptyBody":true})),
    );
    assert!(empty.is_err());
    assert_eq!(list(&f.ctx, &f.workspace).unwrap()[0]["latestVersion"], 2);
}

#[test]
fn old_manifest_without_creator_run_or_checks_stays_readable_and_erased_author_is_detached() {
    let f = Fixture::new();
    let a = f.publish("first", "one", &f.args()).unwrap();
    let id = a["page_id"].as_str().unwrap();
    let saved = f.root().join(id).join("pagina.json");
    let mut old = fs::read_json(&saved).unwrap();
    old.as_object_mut().unwrap().remove("createdByRunId");
    fs::write_json(&saved, &old).unwrap();
    let view = detail(&f.ctx, &f.workspace, id, None).unwrap();
    assert!(view["page"]["createdByRunId"].is_null());
    assert!(view["page"]["versions"][0]["checks"].is_null());
    assert_eq!(view["page"]["createdBy"]["conversationId"], "chat");
    let ledger = f
        .ctx
        .workspace_dir(&f.workspace)
        .unwrap()
        .join(".creator/archive-deletions.json");
    fs::write_json(
        &ledger,
        &json!([{"conversationId":"chat","deletedAt":f.ctx.now,"projectId":"a-hub","runIds":[]}]),
    )
    .unwrap();
    assert!(list(&f.ctx, &f.workspace).unwrap()[0]["createdBy"]["conversationId"].is_null());
    detach_deleted_conversation(&f.ctx, &f.workspace, "chat").unwrap();
    let changed = fs::read_json(&saved).unwrap();
    assert!(changed["createdBy"]["conversationId"].is_null());
    assert_eq!(changed["createdBy"]["agent"], "codex");
    assert_eq!(
        read_version(&f.ctx, &f.workspace, id, None).unwrap(),
        "<script>1</script>"
    );
}

#[test]
fn deleting_one_page_removes_its_versions_and_exports_and_preserves_other_files() {
    let f = Fixture::new();
    let first = f.publish("first", "one", &f.args()).unwrap();
    let id = first["page_id"].as_str().unwrap();
    let other = f.publish("first", "two", &f.args()).unwrap();
    let cached = browser_export(&f.ctx, &f.workspace, id, Some(1), |source| {
        Ok(format!("<style>test</style>{source}"))
    })
    .unwrap();
    assert!(cached.is_file());
    let personal = f.root().join(id).join("unexpected.txt");
    disk::write(&personal, "private").unwrap();
    assert!(delete_page(&f.ctx, &f.workspace, id).is_err());
    assert_eq!(disk::read(&personal).unwrap(), b"private");
    disk::rename(&personal, f._temp.path().join("private.txt")).unwrap();
    delete_page(&f.ctx, &f.workspace, id).unwrap();
    assert!(!cached.exists());
    assert!(!f.root().join(id).exists());
    assert_eq!(read(&f.ctx, &f.workspace, id).unwrap_err().status, 404);
    assert_eq!(
        f.publish("first", "one", &f.args()).unwrap_err().status,
        404
    );
    assert_eq!(
        list(&f.ctx, &f.workspace).unwrap()[0]["pageId"],
        other["page_id"]
    );
}

#[test]
fn wrong_project_or_read_only_role_cannot_delete() {
    let mut f = Fixture::new();
    let first = f.publish("first", "one", &f.args()).unwrap();
    let id = first["page_id"].as_str().unwrap();
    let other = Fixture::create_project(&f.ctx, "Other");
    assert_eq!(delete_page(&f.ctx, &other, id).unwrap_err().status, 404);
    struct ReadOnly;
    impl crate::WorkspaceAuthorization for ReadOnly {
        fn authorize(&self, _: &ProjectsContext, _: &Value, action: &str) -> ProjectsResult<()> {
            if action == "workspace.read" {
                Ok(())
            } else {
                Err(ProjectsError::new(403, "forbidden", "Access denied."))
            }
        }
    }
    f.ctx.authorization = Some(std::sync::Arc::new(ReadOnly));
    assert_eq!(
        delete_page(&f.ctx, &f.workspace, id).unwrap_err().status,
        403
    );
    assert_eq!(
        read(&f.ctx, &f.workspace, id).unwrap(),
        "<script>1</script>"
    );
}

#[test]
fn closed_turn_records_only_the_results_it_wrote_and_remembers_the_physical_copy() {
    let f = Fixture::new();
    let m = registry::read_manifest_raw(&f.ctx, &f.workspace).unwrap();
    let copy = crate::git::owned_worktree_path(&f.ctx, &m, "chat");
    disk::create_dir_all(&copy).unwrap();
    disk::write(copy.join(".git"), "fixture pointer").unwrap();
    disk::write(copy.join("old.html"), "pre-existing").unwrap();
    let state = f._temp.path().join("turn-state");
    disk::create_dir(&state).unwrap();
    let turns = codevalanche_fs_journal::turn::TurnStore::open(&copy, &state).unwrap();
    let started = turns.begin("observed-turn", 100).unwrap();
    disk::write(copy.join("made.html"), "<h1>Agent work</h1>").unwrap();
    disk::write(copy.join("shot.png"), [137, 80, 0, 1]).unwrap();
    disk::write(copy.join("build.rs"), "not a result").unwrap();
    record_file_scopes(
        &f.ctx,
        &f.workspace,
        "chat",
        "r",
        &copy,
        &serde_json::to_value(started).unwrap(),
    )
    .unwrap();
    assert!(file_scopes(&f.ctx, &f.workspace, "chat")
        .unwrap()
        .is_empty());
    let closed = turns.finish("observed-turn", 200).unwrap();
    record_file_scopes(
        &f.ctx,
        &f.workspace,
        "chat",
        "r",
        &copy,
        &serde_json::to_value(closed).unwrap(),
    )
    .unwrap();
    let scopes = file_scopes(&f.ctx, &f.workspace, "chat").unwrap();
    assert_eq!(scopes.keys().collect::<Vec<_>>(), vec!["made.html", "shot.png"]);
    assert_eq!(scopes["made.html"]["kind"], "copy");
    assert_eq!(scopes["made.html"]["runId"], "r");
    assert_eq!(
        scopes["made.html"]["identity"],
        registry::capture_folder_identity(&copy).unwrap()
    );
    assert!(
        list(&f.ctx, &f.workspace).unwrap().is_empty(),
        "A file scope alone never implies a published page."
    );
}

#[test]
fn unknown_kinds_remain_visible_and_byte_identical_while_legacy_pages_open_as_html() {
    let f = Fixture::new();
    let unknown = f.publish("run", "one", &f.args()).unwrap();
    let old = f.publish("run", "two", &f.args()).unwrap();
    let old_id = old["page_id"].as_str().unwrap();
    let old_path = f.root().join(old_id).join("pagina.json");
    let mut old_meta = fs::read_json(&old_path).unwrap();
    old_meta.as_object_mut().unwrap().remove("kind");
    fs::write_json(&old_path, &old_meta).unwrap();
    assert_eq!(
        detail(&f.ctx, &f.workspace, old_id, None).unwrap()["page"]["kind"],
        "html"
    );
    let id = unknown["page_id"].as_str().unwrap();
    let saved = f.root().join(id).join("pagina.json");
    let mut next = fs::read_json(&saved).unwrap();
    next["kind"] = json!("future-test-surface");
    next["versions"] = json!({"payload":["future document"]});
    next["unknownField"] = json!({"opaqueBytes":[1,2,3]});
    fs::write_json(&saved, &next).unwrap();
    let original = disk::read(&saved).unwrap();
    let rows = list(&f.ctx, &f.workspace).unwrap();
    let row = rows.iter().find(|r| r["pageId"] == id).unwrap();
    assert_eq!(row["title"], "Weekly figures");
    assert_eq!(row["kind"], "future-test-surface");
    assert_eq!(row["supported"], false);
    assert_eq!(
        rows.iter().find(|r| r["pageId"] == old_id).unwrap()["supported"],
        true
    );
    let mut update = f.args();
    update["page_id"] = json!(id);
    let refused = publish_checked(
        &f.ctx,
        &f.workspace,
        "chat",
        "codex",
        "r",
        "new",
        &f.run_root,
        update.as_object().unwrap(),
        |_| panic!("Unknown page must not be rendered"),
    )
    .unwrap_err();
    assert_eq!(
        (refused.status, refused.code.as_str()),
        (409, "page_kind_unsupported")
    );
    assert_eq!(
        read(&f.ctx, &f.workspace, id).unwrap_err().code,
        "page_kind_unsupported"
    );
    assert_eq!(
        browser_export(&f.ctx, &f.workspace, id, None, |_| panic!())
            .unwrap_err()
            .code,
        "page_kind_unsupported"
    );
    assert_eq!(
        delete_page(&f.ctx, &f.workspace, id).unwrap_err().code,
        "page_kind_unsupported"
    );
    let ledger = f
        .ctx
        .workspace_dir(&f.workspace)
        .unwrap()
        .join(".creator/archive-deletions.json");
    fs::write_json(&ledger, &json!([{"conversationId":"chat"}])).unwrap();
    detach_deleted_conversation(&f.ctx, &f.workspace, "chat").unwrap();
    fs::write_json(&f.root().join("deletion.json"), &json!(id)).unwrap();
    assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 2);
    assert_eq!(disk::read(saved).unwrap(), original);
}

#[test]
fn version_append_accepts_the_specified_person_author_without_fabricating_an_agent() {
    let f = Fixture::new();
    let first = f.publish("run", "one", &f.args()).unwrap();
    let mut page = store::page(
        &f.root(),
        &f.workspace,
        id(first["page_id"].as_str().unwrap()).unwrap(),
    )
    .unwrap();
    let by = json!({"kind":"person"});
    let (changed, retired) = page
        .append_version(
            "Weekly figures",
            f.ctx.now.clone(),
            None,
            by.clone(),
            "restored bytes",
            None,
        )
        .unwrap();
    assert!(changed && retired.is_none());
    assert_eq!(page.latest().unwrap().version, 2);
    assert_eq!(page.latest().unwrap().by, by);
    assert_eq!(page.versions[0].by["kind"], "agent");
}

#[test]
fn a_page_whose_saved_file_changed_or_is_gone_can_still_be_deleted() {
    for gone in [false, true] {
        let f = Fixture::new();
        let page = f.publish("first", "one", &f.args()).unwrap();
        let id = page["page_id"].as_str().unwrap();
        let saved = f.root().join(id).join("v0001/index.html");
        if gone { disk::remove_file(&saved).unwrap() } else { disk::write(&saved, "changed outside").unwrap() }
        assert!(read(&f.ctx, &f.workspace, id).is_err());
        delete_page(&f.ctx, &f.workspace, id).unwrap();
        assert!(!f.root().join(id).exists());
        assert!(list(&f.ctx, &f.workspace).unwrap().is_empty());
    }
}

#[test]
fn a_page_that_got_a_new_version_comes_first_in_the_list() {
    let mut f = Fixture::new();
    let mut args = f.args();
    let first = f.publish("first", "one", &args).unwrap();
    f.ctx.now = "2026-11-27T10:00:00.000Z".into();
    let second = f.publish("first", "two", &args).unwrap();
    let order = |f: &Fixture| list(&f.ctx, &f.workspace).unwrap().iter().map(|row| row["pageId"].clone()).collect::<Vec<_>>();
    assert_eq!(order(&f), [second["page_id"].clone(), first["page_id"].clone()]);
    f.ctx.now = "2026-11-28T10:00:00.000Z".into();
    args["page_id"] = first["page_id"].clone();
    args["base_version"] = json!(1);
    disk::write(f.run_root.join(args["path"].as_str().unwrap()), "<p>second version</p>").unwrap();
    f.publish("first", "three", &args).unwrap();
    assert_eq!(order(&f), [first["page_id"].clone(), second["page_id"].clone()]);
    assert_eq!(list(&f.ctx, &f.workspace).unwrap()[0]["updatedAt"], f.ctx.now);
}
