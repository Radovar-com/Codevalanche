// The background prompt-queue dispatch's pure parts replay the Node oracle
// (scripts/fn3/queue-dispatch-oracle.mts): preparation, claim identity and the
// claim settlement key; and the queue ledger files read as scheduling hints.
use codevalanche_agent_runtime::workspace::{queue_dispatch as d, queue_ledger_files as files};
use serde_json::{json, Value};

fn answer(result: Result<Value, &'static str>) -> Value {
    match result {
        Ok(request) => json!({"ok":true,"request":request}),
        Err(reason) => json!({"ok":false,"reason":reason}),
    }
}

#[test]
fn ledger_files_hint_which_conversations_may_hold_work() {
    let root = std::env::temp_dir().join(format!("fn3-ledger-hint-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let dir = files::directory(&root);
    assert_eq!(files::work_hint(&dir, None).unwrap(), None);
    assert_eq!(files::presence(&dir).unwrap(), None);
    std::fs::create_dir_all(&dir).unwrap();
    assert_eq!(files::presence(&dir).unwrap(), None, "an empty directory holds nothing");
    let canonical = format!("{}.json", files::path_segment(" conv-1 ").unwrap());
    assert!(canonical.starts_with("conv-1-") && canonical.len() == "conv-1-".len() + 64 + 5);
    std::fs::write(dir.join(&canonical), r#"{"conversationId":"conv-1","rows":[{"rowId":"r"}]}"#).unwrap();
    std::fs::write(dir.join(format!("{}.json", files::legacy_segment("conv 2"))), r#"{"conversationId":"conv 2","rows":[]}"#).unwrap();
    std::fs::write(dir.join("conv_3.json"), r#"{"conversationId":"conv-3","rows":[],"draftTransfer":{"x":1}}"#).unwrap();
    std::fs::write(dir.join("broken.json"), "{").unwrap();
    std::fs::write(dir.join("notes.txt"), "ignored").unwrap();
    let hint = files::work_hint(&dir, None).unwrap().unwrap();
    assert_eq!(hint.may_hold(), vec!["conv-1".to_owned(), "conv-3".to_owned()]);
    assert!(hint.unattributed, "unreadable bytes cannot be attributed");
    let wanted = ["conv 2".to_owned(), "conv-1".to_owned()];
    let targeted = files::work_hint(&dir, Some(&wanted)).unwrap().unwrap();
    assert_eq!(targeted.conversations, vec![("conv 2".to_owned(), false), ("conv-1".to_owned(), true)]);
    assert!(!targeted.unattributed);
    let names = files::presence(&dir).unwrap().unwrap();
    assert!(files::present(&names, "conv-1").unwrap() && files::present(&names, "conv 2").unwrap() && !files::present(&names, "conv-9").unwrap());
    assert!(files::normalize_conversation_id("   ").is_err());
    assert_eq!(files::legacy_segment("  "), "default");
    let _ = std::fs::remove_dir_all(&root);
}
