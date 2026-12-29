use super::*;

/// The conversation history of an older version, opened for the first time by this one.
#[test]
fn an_older_history_is_published_once_and_keeps_a_single_name() {
    let profile = std::env::temp_dir().join(format!("canonical-history-{}", std::process::id()));
    let _ = fs::remove_dir_all(&profile);
    fs::create_dir_all(&profile).unwrap();
    let c = Context {
        storage_root: profile.join("storage"),
        profile_dir: Some(profile.clone()),
        tenant_id: "tenant".into(),
        user_id: "user".into(),
        pc_name: "pc".into(),
        browser_policy: false,
        now: None,
    };
    let mut record = json!({
        "v": 1, "rev": 1, "type": "initialized", "at": "2026-10-01T10:00:00.000Z",
        "identity": {"tenantId": "tenant", "workspaceId": "w", "conversationId": "id"},
        "identityHash": identity_hash("tenant", "w", "id", "creator"),
        "prevDigest": null, "branchAnchor": null,
    });
    record["digest"] = json!(digest(&json!(["creator-conversation-turn-record-v1", record])));
    let legacy = path(&profile, "tenant", "w", "id", "creator");
    fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    let before = format!("{record}\n");
    fs::write(&legacy, &before).unwrap();

    for _ in 0..2 {
        assert_eq!(read(&c, "w", "id").unwrap(), Vec::<Value>::new());
        let published = path(&profile, "tenant", "w", "id", "codevalanche");
        verify(&fs::read(&published).unwrap(), &c, "w", "id", "codevalanche").unwrap();
        let names: Vec<_> = fs::read_dir(published.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, ["turns.jsonl"]);
        assert_eq!(codevalanche_contained_fs::hard_link::link_count(&published).unwrap(), 1);
        assert_eq!(fs::read_to_string(&legacy).unwrap(), before);
    }
    fs::remove_dir_all(&profile).unwrap();
}

/// A crash left staged names behind, and this process has the number of the one that crashed.
#[test]
fn a_staged_name_left_by_a_crash_is_passed_over() {
    let folder = std::env::temp_dir().join(format!("canonical-stage-{}", std::process::id()));
    let _ = fs::remove_dir_all(&folder);
    fs::create_dir_all(&folder).unwrap();
    for serial in 0..8 {
        fs::write(folder.join(format!("turns.jsonl.{}-{serial}.migration.tmp", std::process::id())), b"left").unwrap();
    }
    let first = stage(&folder, b"one").unwrap();
    let second = stage(&folder, b"two").unwrap();
    assert_ne!(first, second);
    assert_eq!(fs::read(&first).unwrap(), b"one");
    assert_eq!(fs::read(&second).unwrap(), b"two");
    fs::remove_dir_all(&folder).unwrap();
}
