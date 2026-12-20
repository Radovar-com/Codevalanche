use super::*;

#[test]
fn ledger_names_follow_the_queue_spellings() {
    let (name, relative) = ledgers(" conv-1 ").unwrap();
    assert!(name.starts_with("conv-1-") && name.ends_with(".json"));
    assert_eq!(relative[0], format!(".creator/prompt-queues/{name}"));
    assert_eq!(relative[1], ".creator/prompt-queues/conv-1.json");
    assert!(ledgers("   ").is_err());
}

#[test]
fn a_run_holds_its_conversation_until_a_clean_terminal_state() {
    let manifest = serde_json::json!({"id":"w1","rootDir":"/code"});
    let run = |status: &str, degraded: bool, id: &str, root: &str| {
        serde_json::json!({"status":status,"degradedEvents":if degraded {serde_json::json!([{}])} else {serde_json::json!([])},
            "workspace":{"id":id,"rootRef":format!("local:{root}"),"conversationId":" c1 "}})
    };
    assert!(holds(&run("running", false, "w1", "/x")) && same_workspace(&run("running", false, "w1", "/x"), &manifest));
    assert!(same_workspace(&run("paused", false, "other", "/code"), &manifest));
    assert!(!same_workspace(&run("paused", false, "other", "/x"), &manifest));
    assert!(holds(&run("interrupted", false, "w1", "/code")));
    assert!(holds(&run("finished", true, "w1", "/code")));
    assert!(!holds(&run("cancelled", false, "w1", "/code")));
    assert!(holds(&serde_json::json!({"status":"finished"})));
    assert_eq!(conversation_of(&run("running", false, "w1", "/code")).as_deref(), Some("c1"));
    // A run without a chat id holds no chat (the General chat is retired).
    assert_eq!(conversation_of(&serde_json::json!({"workspace":{}})), None);
    assert_eq!(conversation_of(&serde_json::json!({"workspace":{"conversationId":"  "}})), None);
}

#[test]
fn queue_rows_count_both_spellings_and_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let queues = dir.path().join(".creator/prompt-queues");
    std::fs::create_dir_all(&queues).unwrap();
    let (_, relative) = ledgers("c1").unwrap();
    assert_eq!(rows(dir.path(), &relative[0]).unwrap(), 0);
    std::fs::write(dir.path().join(&relative[1]), r#"{"rows":[{},{}]}"#).unwrap();
    assert_eq!(rows(dir.path(), &relative[1]).unwrap(), 2);
    std::fs::write(dir.path().join(&relative[0]), "not json").unwrap();
    assert!(rows(dir.path(), &relative[0]).is_err());
}

#[test]
fn nothing_is_admitted_before_the_journal_is_bound() {
    if bound_store().is_some() {
        return;
    }
    let ctx = Context::new(codevalanche_projects::ProjectsContext {
        storage_root: "/s".into(),
        profile_dir: "/p".into(),
        home_dir: "/h".into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    });
    assert_eq!(RuntimeArchiveEvidence.reserve(&ctx, "w1", "c1").err().unwrap().code, "native_owner_unavailable");
    let manifest = serde_json::json!({"id":"w1"});
    assert_eq!(RuntimeArchiveEvidence.active_conversation_ids(&ctx, &manifest).err().unwrap().code, "native_owner_unavailable");
}
