use super::*;

#[test]
fn latest_compare_preserves_empty_index_and_refuses_invalid_ids() {
    let parent = std::env::var_os("FN1_TEST_ROOT").expect("synthetic projects fixture root");
    std::fs::create_dir_all(&parent).unwrap();
    let fixture = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: fixture.path().join("storage"),
        profile_dir: fixture.path().join("profile"),
        home_dir: fixture.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let manifest = json!({"id": "fixture"});

    for index in [json!({}), json!({"snapshots": {}}), json!({"snapshots": []})] {
        let mut reads = 0;
        let result = latest_with_index_reader(&ctx, &manifest, || {
            reads += 1;
            Ok(index.clone())
        })
        .unwrap();
        assert_eq!(result, Value::Null);
        assert_eq!(reads, 1);
    }

    let mut reads = 0;
    let err = latest_with_index_reader(&ctx, &manifest, || {
        reads += 1;
        Ok(json!({"snapshots": [{"id": 7}]}))
    })
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "snapshot_id_invalid"));
    assert_eq!(reads, 1);

    let err = snapshot_tree_from_index(&ctx, &manifest, "requested", &json!({"snapshots": {}}))
        .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (404, "snapshot_not_found"));

    let err = snapshot_tree_from_index(
        &ctx,
        &manifest,
        "requested",
        &json!({"snapshots": [{"id": null}, {"id": "requested"}]}),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "snapshot_id_invalid"));

    let mut indexes = [
        json!({"snapshots": [{"id": "previous"}, {"id": "newest"}]}),
        json!({"snapshots": []}),
    ]
    .into_iter();
    let err = latest_with_index_reader(&ctx, &manifest, || {
        Ok(indexes.next().expect("two snapshot index observations"))
    })
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (404, "snapshot_not_found"));
    assert_eq!(err.message, "Snapshot previous was not found in workspace fixture.");
    assert!(indexes.next().is_none());
}
