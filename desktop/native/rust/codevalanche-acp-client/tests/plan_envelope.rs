//! Plan in chat 1.3 (Maintainer, 7 Dec 2026): an ACP agent's plan
//! (`session/update` with `sessionUpdate: "plan"`, or the newer
//! `"plan_update"`) becomes the same `codevalanche.agent_plan.v1` envelope the
//! chat already draws for Claude and Codex. Each update carries the whole list.
use codevalanche_acp_client::plan_envelope;
use serde_json::json;

#[test]
fn an_acp_plan_update_becomes_the_agent_plan_envelope() {
    let update = json!({"sessionUpdate":"plan","entries":[
        {"content":"Read the screens","priority":"high","status":"completed"},
        {"content":"Wire the rules","priority":"medium","status":"in_progress"},
        {"content":"Run the tests","priority":"low","status":"pending"}]});
    let plan = plan_envelope(&update, "2026-12-07T10:00:00.000Z").expect("a plan");
    assert_eq!(plan["format"], "codevalanche.agent_plan.v1");
    assert_eq!(plan["source"], "acp_agent");
    let states: Vec<_> = plan["steps"].as_array().unwrap().iter().map(|s| (s["title"].as_str().unwrap().to_owned(), s["state"].as_str().unwrap().to_owned())).collect();
    assert_eq!(states, vec![
        ("Read the screens".to_owned(), "done".to_owned()),
        ("Wire the rules".to_owned(), "in_progress".to_owned()),
        ("Run the tests".to_owned(), "pending".to_owned()),
    ]);
    assert_eq!(plan["currentStepId"], plan["steps"][1]["id"]);
    assert_eq!(plan["updatedAt"], "2026-12-07T10:00:00.000Z");
    // The newer shape carries the entries under `plan`.
    let newer = json!({"sessionUpdate":"plan_update","plan":{"type":"todo","planId":"p1","entries":[{"content":"Only","status":"completed"}]}});
    let plan = plan_envelope(&newer, "2026-12-07T10:00:00.000Z").expect("a plan");
    assert_eq!(plan["steps"][0]["state"], "done");
    assert!(plan["currentStepId"].is_null());
    // Anything else is not a plan; a bad status makes no envelope.
    assert!(plan_envelope(&json!({"sessionUpdate":"agent_message_chunk"}), "x").is_none());
    assert!(plan_envelope(&json!({"sessionUpdate":"plan","entries":[{"content":"A","status":"weird"}]}), "x").is_none());
}

/// The chat drops a plan with a title longer than its limit, counted in UTF-16
/// units: one long step with an emoji hid the whole list.
#[test]
fn a_long_step_with_an_emoji_does_not_hide_the_plan() {
    const READER: &str = include_str!("../../../../../lib/generated/contracts/wire-constants/wire-constants.ts");
    const NAME: &str = "export const AGENT_PLAN_STEP_TITLE_MAX = ";
    let start = READER.find(NAME).expect("the reader's limit") + NAME.len();
    let max: usize = READER[start..].chars().take_while(char::is_ascii_digit).collect::<String>().parse().unwrap();
    for before in [0, max - 2, max - 1] {
        let content = format!("{}\u{1F680}{}", "a".repeat(before), "b".repeat(max));
        let plan = plan_envelope(&json!({"sessionUpdate":"plan","entries":[{"content":content,"status":"pending"}]}), "2026-12-07T10:00:00.000Z").expect("a plan");
        let title = plan["steps"][0]["title"].as_str().unwrap();
        assert!(title.encode_utf16().count() <= max, "{} > {max}", title.encode_utf16().count());
        assert_eq!(title.encode_utf16().count(), if before == max - 1 { max - 1 } else { max });
        assert!(content.starts_with(title));
    }
}

#[test]
fn acp_counts_steps_separately_from_title_units() {
    for count in [60, 61] {
        let entries = vec![json!({"content":"🚀".repeat(100),"status":"pending"}); count];
        let update = json!({"sessionUpdate":"plan","entries":entries});
        let plan = plan_envelope(&update, "2026-01-01T00:00:00.000Z");
        assert_eq!(plan.is_some(), count == 60);
    }
}
