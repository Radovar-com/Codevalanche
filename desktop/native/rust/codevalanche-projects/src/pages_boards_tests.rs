use super::*;

fn create(f: &Fixture) -> Value {
    let frames: Vec<_> = ["A", "B", "C"]
        .into_iter()
        .map(|name| {
            let file = format!("{name}.html");
            disk::write(
                f.run_root.join(&file),
                format!("<p>{name}</p><script>window.count=1</script>"),
            )
            .unwrap();
            json!({"name":name,"path":file,"width":390,"height":780})
        })
        .collect();
    json!({"title":"Checkout screens","frames":frames})
}

fn send(f: &Fixture, call: &str, args: &Value) -> ProjectsResult<Value> {
    publish_board(
        &f.ctx,
        &f.workspace,
        "chat",
        "local",
        "run-01",
        call,
        &f.run_root,
        args,
        |s| Ok(json!({"ok":true,"bytes":s.len()})),
    )
}
fn save(f: &Fixture, req: &str, board: &Value, extra: Value) -> ProjectsResult<Value> {
    let mut args = json!({"action":"saveBoard","expectedWorkspaceId":f.workspace,"requestId":req,"board":board});
    args.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    save_board(
        &f.ctx,
        &f.workspace,
        &serde_json::to_vec(&args).unwrap(),
        |s| Ok(json!({"bytes":s.len()})),
    )
}

#[test]
fn board_moves_duplicate_restart_selection_and_one_frame_revision_keep_other_html_byte_identical() {
    let f = Fixture::new();
    let args = create(&f);
    let r = send(&f, "one", &args).unwrap();
    let id = r["board_id"].as_str().unwrap();
    let [a, b, c] = ["A", "B", "C"].map(|n| {
        r["page_ids"][(n.as_bytes()[0] - b'A') as usize]
            .as_str()
            .unwrap()
    });
    assert_eq!(send(&f, "one", &args).unwrap(), r);
    let first = board_detail(&f.ctx, &f.workspace, id).unwrap();
    let mut layout = first["board"].clone();
    let original = read(&f.ctx, &f.workspace, a).unwrap();
    let agent_read = || read_board(&f.ctx, &f.workspace, id, "chat", "local").unwrap();
    assert_eq!(agent_read()["manual_changes"], json!([]));
    layout["frames"][0]["x"] = json!(2100.0);
    layout["frames"][0]["locked"] = json!(true);
    layout["notes"] =
        json!([{"id":"note","kind":"heading","text":"Proposed layouts","x":0.0,"y":-80.0}]);
    layout["chosen"] = json!(b);
    let moved = save(&f, "move-001", &layout, json!({})).unwrap();
    assert_eq!(save(&f, "move-001", &layout, json!({})).unwrap(), moved);
    assert_eq!(
        save(&f, "stale-001", &layout, json!({}))
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(
        read(&f.ctx, &f.workspace, a).unwrap().as_bytes(),
        original.as_bytes()
    );
    assert_eq!(
        board_detail(&f.ctx.clone(), &f.workspace, id).unwrap()["board"],
        moved["board"]
    );
    assert_eq!(agent_read()["manual_changes"][0]["choice_changed"], true);
    assert_eq!(agent_read()["manual_changes"], json!([]));
    let mut duplicate = moved["board"].clone();
    let mut copy = duplicate["frames"][1].clone();
    copy["pageId"] = json!("");
    copy["x"] = json!(-512.0);
    duplicate["frames"].as_array_mut().unwrap().push(copy);
    let dup = save(&f, "copy-001", &duplicate, json!({"duplicatePageId":b})).unwrap();
    let d = dup["board"]["frames"][3]["pageId"].as_str().unwrap();
    assert_ne!(d, b);
    let old_b = read(&f.ctx, &f.workspace, b).unwrap();
    assert_eq!(read(&f.ctx, &f.workspace, d).unwrap(), old_b);
    disk::write(f.run_root.join("B.html"), "<p>New B</p>").unwrap();
    f.publish(
        "next",
        "b",
        &json!({"page_id":b,"base_version":1,"path":"B.html","title":"New B"}),
    )
    .unwrap();
    let now = board_detail(&f.ctx, &f.workspace, id).unwrap();
    assert_eq!(now["board"]["frames"][1]["version"], 2);
    assert_eq!(now["board"]["frames"][1]["agentChanged"], true);
    assert_eq!(now["board"]["frames"][1]["previousVersion"], 1);
    assert_eq!(read(&f.ctx, &f.workspace, d).unwrap(), old_b);
    for page in [a, c, d] {
        assert_eq!(
            detail(&f.ctx, &f.workspace, page, None).unwrap()["version"],
            1
        );
    }
    let add = json!({"title":"Other","board_id":id,"base_version":3,"frames":[{"name":"E","path":"A.html"}]});
    send(&f, "new", &add).unwrap();
    let final_board = board_detail(&f.ctx, &f.workspace, id).unwrap();
    assert!(final_board["board"]["frames"][4]["x"].as_f64().unwrap() >= 2490.0);
    assert_eq!(final_board["board"]["frames"][0]["x"], 2100.0);
    assert_eq!(final_board["versions"], json!([1, 2, 3, 4]));
    let restored = save(
        &f,
        "restore-001",
        &final_board["board"],
        json!({"restoreVersion":1}),
    )
    .unwrap();
    assert_eq!(restored["board"]["frames"].as_array().unwrap().len(), 3);
    assert_eq!(restored["board"]["frames"][1]["version"], 2);
}

#[test]
fn board_publication_is_all_or_recoverable_after_a_crash() {
    let f = Fixture::new();
    let args = create(&f);
    let mut bad = args.clone();
    bad["frames"][2]["path"] = json!("../other.html");
    assert!(send(&f, "unsafe", &bad).is_err());
    assert!(list(&f.ctx, &f.workspace).unwrap().is_empty());
    store::STOP_AFTER_HTML.with(|fault| fault.set(true));
    assert!(send(&f, "crash", &args).is_err());
    let recovered = boards(&f.ctx.clone(), &f.workspace).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 3);
    assert_eq!(
        send(&f, "crash", &args).unwrap()["board_id"],
        recovered[0]["boardId"]
    );
    let mut wrong = recovered[0].clone();
    wrong["frames"][2]["pageId"] = wrong["frames"][0]["pageId"].clone();
    assert!(save(&f, "bad", &wrong, json!({})).is_err());
    let other = Fixture::create_project(&f.ctx, "Other");
    assert!(board_detail(&f.ctx, &other, recovered[0]["boardId"].as_str().unwrap()).is_err());
}

#[test]
fn page_issue_for_a_bad_frame_preserves_the_last_saved_layout() {
    let f = Fixture::new();
    let result = send(&f, "board", &create(&f)).unwrap();
    let id = result["board_id"].as_str().unwrap();
    let before = board_detail(&f.ctx, &f.workspace, id).unwrap();
    let mut broken = before["board"].clone();
    broken["frames"][0]["width"] = json!(1);
    let response = crate::http::error_response(save(&f, "bad-size", &broken, json!({})).unwrap_err());
    assert_eq!(response.status, 400);
    assert_eq!(response.body, json!({
        "ok": false, "code": "invalid_publication", "pageIssue": "board_frame",
        "error": "Choose independent pages, a name and a valid size for each frame."
    }));
    assert_eq!(board_detail(&f.ctx, &f.workspace, id).unwrap(), before);
}

#[test]
fn a_save_from_an_older_version_leaves_the_stored_board_and_a_merged_one_keeps_both_edits() {
    fn files(dir: &std::path::Path, out: &mut std::collections::BTreeMap<std::path::PathBuf, Vec<u8>>) {
        for entry in disk::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files(&path, out);
            } else if path.extension().is_none_or(|e| e != "lock") {
                out.insert(path.clone(), disk::read(&path).unwrap());
            }
        }
    }
    let f = Fixture::new();
    let made = send(&f, "one", &create(&f)).unwrap();
    let id = made["board_id"].as_str().unwrap();
    let opened = board_detail(&f.ctx, &f.workspace, id).unwrap()["board"].clone();
    let note = |id: &str| json!({"id":id,"kind":"note","text":id,"x":0.0,"y":0.0});
    let mut theirs = opened.clone();
    theirs["notes"] = json!([note("theirs")]);
    let stored = save(&f, "theirs-01", &theirs, json!({})).unwrap()["board"].clone();
    let root = open_store(&f.ctx, &f.workspace).unwrap().unwrap();
    let on_disk = || {
        let mut all = std::collections::BTreeMap::new();
        files(&root, &mut all);
        all
    };
    let before = on_disk();
    let mut mine = opened.clone();
    mine["frames"][0]["x"] = json!(700.0);
    mine["notes"] = json!([note("mine")]);
    for _ in 0..3 {
        let refused = save(&f, "mine-0001", &mine, json!({})).unwrap_err();
        assert_eq!((refused.status, refused.code.as_ref()), (409, "board_version_conflict"));
        assert_eq!(on_disk(), before);
    }
    // What the window sends after reading the board again: its edit on top of theirs.
    let mut merged = stored.clone();
    merged["frames"][0]["x"] = json!(700.0);
    merged["notes"] = json!([note("mine"), note("theirs")]);
    let kept = save(&f, "mine-0002", &merged, json!({})).unwrap();
    assert_eq!(save(&f, "mine-0002", &merged, json!({})).unwrap(), kept);
    let reopened = board_detail(&f.ctx.clone(), &f.workspace, id).unwrap();
    assert_eq!(reopened["versions"], json!([1, 2, 3]));
    assert_eq!(reopened["board"]["frames"][0]["x"], 700.0);
    assert_eq!(reopened["board"]["notes"], merged["notes"]);
}

#[test]
fn a_damaged_board_is_listed_as_damaged_beside_the_good_ones_and_its_file_stays() {
    let f = Fixture::new();
    let good = send(&f, "good", &create(&f)).unwrap();
    let mut args = create(&f);
    args["title"] = json!("Landing");
    let bad = send(&f, "bad", &args).unwrap()["board_id"].as_str().unwrap().to_owned();
    let root = open_store(&f.ctx, &f.workspace).unwrap().unwrap();
    let file = root.join(format!("boards/{bad}.json"));
    let whole = disk::read_to_string(&file).unwrap();
    let wrong_page = {
        let mut value: Value = serde_json::from_str(&whole).unwrap();
        value["versions"][0]["board"]["frames"][0]["pageId"] = json!("not-a-page");
        value.to_string()
    };
    // Cut short by a sudden stop, emptied, and readable but no longer a board.
    for (content, title) in [
        (&whole[..whole.len() / 2], Value::Null),
        ("", Value::Null),
        ("null", Value::Null),
        ("{\"versions\":[]}", Value::Null),
        (wrong_page.as_str(), json!("Landing")),
    ] {
        disk::write(&file, content).unwrap();
        let mut rows = boards(&f.ctx, &f.workspace).unwrap();
        rows.sort_by_key(|row| row["damaged"] == true);
        assert_eq!(rows.len(), 2, "{content}");
        assert_eq!(rows[0]["boardId"], good["board_id"]);
        assert_eq!(rows[0]["frames"].as_array().unwrap().len(), 3);
        assert_eq!(rows[1], json!({"boardId":bad,"title":title,"damaged":true}));
        assert_eq!(disk::read_to_string(&file).unwrap(), content);
    }
    disk::remove_file(&file).unwrap();
    assert_eq!(boards(&f.ctx, &f.workspace).unwrap().len(), 1);
}

#[test]
fn a_board_over_the_size_limit_is_refused_with_its_own_reason_and_stays_as_it_was() {
    let f = Fixture::new();
    let id = send(&f, "one", &create(&f)).unwrap()["board_id"].as_str().unwrap().to_owned();
    let before = board_detail(&f.ctx, &f.workspace, &id).unwrap()["board"].clone();
    let mut board = before.clone();
    let notes: Vec<_> = (0..40)
        .map(|n| json!({"id":format!("n{n}"),"kind":"note","text":"a".repeat(2000),"x":0.0,"y":0.0}))
        .collect();
    board["notes"] = json!(notes);
    let refused = save(&f, "large-001", &board, json!({})).unwrap_err();
    assert_eq!((refused.status, refused.details), (400, Some(json!({"pageIssue":"board_too_large"}))));
    assert_eq!(board_detail(&f.ctx, &f.workspace, &id).unwrap()["board"], before);
    // Shorter notes are accepted.
    board["notes"] = json!(notes[..20]);
    save(&f, "small-001", &board, json!({})).unwrap();
}
