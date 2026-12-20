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
