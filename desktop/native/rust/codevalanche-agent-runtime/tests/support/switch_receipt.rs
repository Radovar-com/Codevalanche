//! Two actual Codex fixture frames with the first receipt reloaded from disk.
use super::*;
use codevalanche_agent_durable_writer::Journal;
use codevalanche_agent_runtime::runtime::plan_stores::handoff_delivery;

fn reopen_completed_turn(chat: &mut Chat) -> Value {
    let run = &chat.request.run_id;
    let mut events = chat.log.runs.remove(run).unwrap();
    let output = events[2]["payload"]["output"].as_object_mut().unwrap();
    let delivery = output.remove("conversationHandoffDelivery").unwrap();
    let receipt = handoff_delivery::normalize_delivery(&delivery).unwrap();
    let mut item = events[2].clone();
    item["kind"] = json!("evidence.added");
    item["payload"].as_object_mut().unwrap().remove("output");
    item["payload"] = handoff_delivery::evidence(item["payload"].take(), &receipt);
    events.insert(2, item);
    let path = chat.scope.workspace_root.join("run-log");
    std::fs::create_dir(&path).unwrap();
    let path = path.canonicalize().unwrap();
    let now = "2026-12-10T01:09:00.000Z";
    let mut log = Journal::open(&path, now, "owner").unwrap();
    for (index, event) in events.iter_mut().enumerate() {
        event["seq"] = json!(index + 1);
        log.append(event, now).unwrap();
    }
    drop(log);
    let replayed = Journal::open(&path, now, "owner")
        .unwrap()
        .verified_events()
        .unwrap();
    assert_eq!(replayed.len(), 5);
    let saved: Value =
        serde_json::from_str(replayed[2]["payload"]["content"].as_str().unwrap()).unwrap();
    assert_eq!(saved, receipt);
    chat.log.runs.insert(run.clone(), replayed);
    saved
}

#[test]
fn switch_wire_reopens_the_edit_receipt_and_sends_only_one_current_request() {
    for lines in [46, 230] {
        let mut chat = Chat::new();
        chat.turn(
            CLAUDE_CLI,
            false,
            "Choose orange.",
            &format!("Old style.\n```css\n{}\n```\nDone.", "x".repeat(12_000)),
        );
        let steps =
            "Give each row an identical height and the same horizontal spacing.\n".repeat(lines);
        let change =
            format!("Reviewed layout.\n{steps}Use green instead of orange.\nKeep margins.");
        chat.turn(CLAUDE_CLI, true, &change, "Understood.");
        let now = "Implement the last change.";
        let (plans, words, plan) = chat.prepare_turn("codex", false, now);
        assert_eq!(words.matches(now).count(), 1);
        assert!(words.contains("Reviewed layout."));
        if lines == 46 {
            assert_eq!(words.matches("Use green instead of orange.").count(), 1);
        } else {
            assert!(words.contains("omittedText"));
        }
        assert_wire(plan, &words, &chat.scope.workspace_root, 0);
        chat.complete(&plans, "First answer.");
        drop(plans);
        let receipt = reopen_completed_turn(&mut chat);
        if lines == 230 {
            assert_eq!(receipt["format"], handoff_delivery::DELIVERY_FORMAT_V2);
            assert!(!receipt["coveredMessageIds"]
                .as_array()
                .unwrap()
                .contains(&json!("desktop-run-user:r-1")));
        } else {
            assert_eq!(receipt["format"], handoff_delivery::DELIVERY_FORMAT_V1);
        }
        let next = "Check the result.";
        let (_plans, second, plan) = chat.prepare_turn("codex", true, next);
        assert_eq!(second, next);
        assert_wire(plan, &second, &chat.scope.workspace_root, 1);
        let frames =
            std::fs::read_to_string(chat.scope.workspace_root.join("wire-1.jsonl")).unwrap();
        let resumed: Vec<Value> = frames
            .lines()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .filter(|f| f["method"] == "thread/resume")
            .collect();
        assert_eq!(resumed.len(), 1);
        assert_eq!(resumed[0]["params"]["threadId"], CODEX);
    }
}
