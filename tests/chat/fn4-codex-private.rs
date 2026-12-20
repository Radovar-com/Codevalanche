use super::*;
    #[test]
    fn native_items_reuse_response_anchors_and_drop_twins() {
        let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
        let dir = tempfile::tempdir_in(root).unwrap();
        let path = dir.path().join("rollout-x.jsonl");
        std::fs::write(&path,r#"{"type":"session_meta","payload":{"id":"session"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"input"}]}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","text":"input"}}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"answer"}]}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","text":"answer"}}}
"#).unwrap();
        let row = parse(&path, "2026-01-01T00:00:00.000Z").unwrap();
        assert_eq!(row.messages.len(), 2);
        assert_eq!(row.messages[0].external_id, "res:1");
        assert_eq!(row.messages[1].external_id, "res:3");
    }
    #[test]
    fn codevalanche_own_rollouts_are_not_imported_back() {
        let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
        let dir = tempfile::tempdir_in(root).unwrap();
        let own = dir.path().join("rollout-own.jsonl");
        std::fs::write(&own, r#"{"type":"session_meta","payload":{"id":"own","originator":"codevalanche","source":"vscode"}}
{"type":"event_msg","payload":{"type":"user_message","message":"input"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"answer"}}
"#).unwrap();
        assert!(parse(&own, "2026-01-01T00:00:00.000Z").is_none());
        let native = dir.path().join("rollout-native.jsonl");
        std::fs::write(&native, r#"{"type":"session_meta","payload":{"id":"native","originator":"Codex Desktop"}}
{"type":"event_msg","payload":{"type":"user_message","message":"input"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"answer"}}
"#).unwrap();
        assert!(parse(&native, "2026-01-01T00:00:00.000Z").is_some());
    }
