use super::*;
#[test]
fn malformed_state_recovers_and_save_is_pretty() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let store = StateStore::new(dir.path());
    std::fs::write(&store.path, b"no JSON").unwrap();
    assert_eq!(store.load(), ImportState::default());
    store
        .transaction(|s| {
            s.autosync.enabled = true;
            Ok(())
        })
        .unwrap();
    assert_eq!(std::fs::read_to_string(&store.path).unwrap(),"{\n  \"version\": 1,\n  \"autosync\": {\n    \"enabled\": true,\n    \"updatedAt\": null\n  },\n  \"sources\": {},\n  \"conversations\": {},\n  \"workspaces\": {},\n  \"history\": []\n}\n");
    assert!(store.load().autosync.enabled);
}
#[test]
fn transactions_do_not_lose_parallel_mutations() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let store = StateStore::new(dir.path());
    std::thread::scope(|scope| {
        for i in 0..20 {
            let store = &store;
            scope.spawn(move || {
                store
                    .transaction(|s| {
                        s.workspaces
                            .insert(format!("key:{i}").into(), i.to_string());
                        Ok(())
                    })
                    .unwrap()
            });
        }
    });
    assert_eq!(store.load().workspaces.len(), 20);
}
// Ș6 FINAL-8 (28 Nov 2026): a record this build does not know (a source a newer build added) is
// left out alone; the conversations imported before stay imported, and the file as it was is
// kept beside the new one before the save.
#[test]
fn s6_one_unknown_import_record_leaves_the_others_and_the_file_is_kept_aside() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let store = StateStore::new(dir.path());
    let record = |source: &str, external: &str| serde_json::json!({"sourceId":source,"externalId":external,"workspaceId":"workspace","conversationId":format!("conv-{external}"),"importedExternalIds":[],"updatedAt":"2026-11-28T00:00:00.000Z"});
    let raw = serde_json::to_string_pretty(&serde_json::json!({"version":1,"autosync":{"enabled":false,"updatedAt":null},"sources":{},"conversations":{"codex:known":record("codex","known"),"future:new":record("a-newer-source","new")},"workspaces":{},"history":[]})).unwrap();
    std::fs::write(&store.path, &raw).unwrap();
    let (state, left_out) = store.load_checked();
    assert!(left_out);
    assert_eq!(state.conversations.len(), 1, "one unknown record emptied every imported conversation");
    store.transaction(|s| { s.autosync.enabled = true; Ok(()) }).unwrap();
    let after = store.load();
    assert!(after.autosync.enabled);
    assert_eq!(after.conversations.len(), 1, "the save kept the conversation imported before");
    let aside = std::fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy() == "conversation-imports.json.corrupt")
        .map(|e| std::fs::read_to_string(e.path()).unwrap()).collect::<Vec<_>>();
    assert_eq!(aside, vec![raw], "the file as it was is kept beside the new one");
    store.transaction(|s| { s.autosync.enabled = false; Ok(()) }).unwrap();
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2 + usize::from(dir.path().join("conversation-imports.json.lock").exists()), "a clean file is not copied again");
}
// FINAL-8b (28 Nov 2026): a state a newer build wrote is not written over, and a file not read
// whole is not saved over when its copy cannot be kept.
#[test]
fn s6_a_state_from_a_newer_build_or_without_its_copy_is_not_written_over() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let store = StateStore::new(dir.path());
    let newer = r#"{"version":2,"conversations":{"codex:a":{"newShape":true}},"history":[]}"#;
    std::fs::write(&store.path, newer).unwrap();
    assert!(store.transaction(|s| { s.autosync.enabled = true; Ok(()) }).is_err());
    assert_eq!(std::fs::read_to_string(&store.path).unwrap(), newer, "the state a newer build wrote was written over");

    std::fs::write(&store.path, "no JSON").unwrap();
    std::fs::create_dir(dir.path().join("conversation-imports.json.corrupt")).unwrap();
    assert!(store.transaction(|s| { s.autosync.enabled = true; Ok(()) }).is_err());
    assert_eq!(std::fs::read_to_string(&store.path).unwrap(), "no JSON", "saved over although its copy failed");
    // A save that changes nothing touches nothing.
    assert!(store.transaction_optional(|_| Ok(((), false))).is_ok());
}
// A file another program holds for a moment is not an empty state: the import stops before it
// starts, so it neither imports everything a second time nor replaces what is known.
#[test]
fn a_state_that_cannot_be_read_for_a_moment_is_not_replaced_by_an_empty_one() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let store = StateStore::new(dir.path());
    store.transaction(|s| { s.workspaces.insert("codex:general".into(), "imported".into()); Ok(()) }).unwrap();
    let known = std::fs::read_to_string(&store.path).unwrap();
    // A folder in its place cannot be read; the file is back while the import runs.
    let held = dir.path().join("held");
    std::fs::rename(&store.path, &held).unwrap();
    std::fs::create_dir(&store.path).unwrap();
    let answer = store.transaction(|s| {
        std::fs::remove_dir(&store.path)?;
        std::fs::rename(&held, &store.path)?;
        s.autosync.enabled = true;
        Ok(())
    });
    assert!(answer.is_err(), "the import ran as if nothing had ever been imported");
    std::fs::remove_dir(&store.path).unwrap();
    std::fs::rename(&held, &store.path).unwrap();
    assert_eq!(std::fs::read_to_string(&store.path).unwrap(), known);
    assert_eq!(store.load().workspaces.len(), 1);
}
#[test]
fn a_record_with_an_impossible_generation_or_identity_is_left_out_alone() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let store = StateStore::new(dir.path());
    let record = |field: &str, value: u64| serde_json::json!({"sourceId":"codex","externalId":"a","workspaceId":"workspace","conversationId":"c","importedExternalIds":[],"updatedAt":"now",field:value});
    for (field, kept, refused) in [("generation", 1, 0), ("identityVersion", 2, 1)] {
        let raw = serde_json::json!({"version":1,"autosync":{"enabled":false,"updatedAt":null},"sources":{},"conversations":{"codex:kept":record(field, kept),"codex:refused":record(field, refused)},"workspaces":{},"history":[]});
        std::fs::write(&store.path, raw.to_string()).unwrap();
        let (state, left_out) = store.load_checked();
        assert!(left_out, "{field}");
        assert_eq!(state.conversations.len(), 1, "{field}");
        assert_eq!(state.conversations.keys().next(), Some(&"codex:kept".into()), "{field}");
    }
}
