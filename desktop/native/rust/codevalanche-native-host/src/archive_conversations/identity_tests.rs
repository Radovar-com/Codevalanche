use super::*;

#[test]
fn settings_archive_projects_only_known_metadata_for_the_right_rows() {
    // This directory contains synthetic catalog inputs only. No transcript or attachment bytes.
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/fixtures/archive-identity");
    let mut state = State::default();
    for details in [false, true] {
        let token = if details {
            "settings-catalog"
        } else {
            "ordinary-catalog"
        };
        let request = json!({
            "tenantRoot":root, "tenantIdUnits":js_json::utf16("local-dev"),
            "queryJson": if details {r#"{"details":"1"}"#} else {"{}"}
        });
        prepare(&mut state, &request, token).unwrap();
        let policies = json!({"policies":[{"workspaceId":"w","path":root.join("w/.creator/archive-deletions.json")}]});
        scan(&mut state, &policies, token).unwrap();
        let result = publish(&mut state, &json!({"collationJson":"[]"}), token).unwrap();
        let body: Value = serde_json::from_str(result["bodyJson"].as_str().unwrap()).unwrap();
        let entries = body["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        let first = entries
            .iter()
            .find(|row| row["conversation"]["id"] == "a")
            .unwrap();
        let other = entries
            .iter()
            .find(|row| row["conversation"]["id"] == "b")
            .unwrap();
        assert!(other.get("fileNames").is_none());
        assert!(other["conversation"].get("lastReplyRecap").is_none());
        if details {
            assert_eq!(first["conversation"]["lastReplyRecap"], "Factură");
            assert_eq!(first["fileNames"], json!(["cost.pdf", "plan.csv"]));
        } else {
            assert!(first["conversation"].get("lastReplyRecap").is_none());
            assert!(first.get("fileNames").is_none());
        }
        assert!(!body.to_string().contains("hidden"));
        if details {
            let cursor = encode_cursor(token, 1);
            let mut plain = request.clone();
            plain["queryJson"] = json!(json!({"cursor":cursor}).to_string());
            assert!(matches!(
                prepare(&mut state, &plain, "plain"),
                Err(Error::Restart)
            ));
            plain["queryJson"] = json!(json!({"cursor":cursor, "details":"1"}).to_string());
            assert!(prepare(&mut state, &plain, "next").is_ok());
            let mut copy = state.snapshots.last().unwrap().entries.clone();
            identity::omit_optional(&mut copy);
            assert!(
                copy.iter()
                    .all(|e| e.file_names.is_empty()
                        && e.conversation.get("lastReplyRecap").is_none())
            );
        }
    }
}
