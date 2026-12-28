//! The chat reads the plan and subagent lines this adapter writes, and drops a
//! line whose text is longer than its limits, counted in UTF-16 units. The
//! limits are read from the reader itself, so the two cannot part unnoticed.
use codevalanche_claude_adapter::Collector;
use serde_json::{json, Value};

const READER: &str = include_str!("../../../../../lib/generated/contracts/wire-constants/wire-constants.ts");

fn limit(source: &str, name: &str) -> usize {
    let start = source.find(&format!("export const {name} = ")).expect(name) + format!("export const {name} = ").len();
    source[start..].chars().take_while(char::is_ascii_digit).collect::<String>().parse().expect(name)
}
fn units(value: &Value) -> usize {
    value.as_str().expect("a text").trim().encode_utf16().count()
}
fn written(collector: &Collector, format: &str) -> Vec<Value> {
    collector.snapshot()["events"].as_array().unwrap().iter()
        .filter(|e| e["type"] == "stdout" && e["content"]["format"] == format)
        .map(|e| e["content"].clone())
        .collect()
}
fn tool(collector: &mut Collector, id: &str, name: &str, input: Value) {
    collector.ingest_stdout(&format!("{}\n", json!({"type":"assistant","message":{"id":format!("msg_{id}"),"model":"fixture-model",
        "content":[{"type":"tool_use","id":id,"name":name,"input":input}]}})));
}
fn child_result(report: &str) -> Value {
    let mut collector = Collector::new(json!({}));
    tool(&mut collector, "toolu_child", "Task", json!({"description":"Review the module","subagent_type":"reviewer"}));
    collector.ingest_stdout(&format!("{}\n", json!({"type":"user","message":{"role":"user","content":[
        {"type":"tool_result","tool_use_id":"toolu_child","content":report}]}})));
    written(&collector, "codevalanche.child_activity.v1").pop().expect("the subagent's end")
}

#[test]
fn a_long_subagent_report_with_an_emoji_keeps_its_end() {
    let max = limit(READER, "CHILD_ACTIVITY_RESULT_PREVIEW_MAX");
    // The emoji takes two units; here it also falls exactly on the cut.
    for before in [3, max - 2, max - 1] {
        let report = format!("{}\u{1F534}{}", "a".repeat(before), "b".repeat(max));
        let end = child_result(&report);
        assert_eq!(end["status"], "finished");
        assert!(units(&end["resultPreview"]) <= max, "{} > {max}", units(&end["resultPreview"]));
        assert_eq!(units(&end["resultPreview"]), if before == max - 1 { max - 1 } else { max });
        assert!(report.starts_with(end["resultPreview"].as_str().unwrap()), "a cut emoji is left out, not broken");
    }
    // A report that fits is kept whole.
    assert_eq!(child_result("Done \u{1F534}")["resultPreview"], "Done \u{1F534}");
}

#[test]
fn a_subagent_step_with_emojis_stays_within_the_reader() {
    let max = limit(READER, "CHILD_ACTIVITY_DETAIL_MAX");
    let session = "11111111-1111-4111-8111-111111111111";
    let mut collector = Collector::new(json!({}));
    collector.ingest_stdout(&format!("{}\n", json!({"type":"system","subtype":"init","session_id":session,"model":"fixture-model"})));
    tool(&mut collector, "toolu_child", "Task", json!({"description":"Review the module"}));
    collector.ingest_stdout(&format!("{}\n", json!({"type":"assistant","parent_tool_use_id":"toolu_child","session_id":session,"message":{"id":"msg_step","model":"fixture-model",
        "content":[{"type":"text","text":"\u{1F50D}".repeat(max)}]}})));
    let last = written(&collector, "codevalanche.child_activity.v1").pop().unwrap();
    assert_eq!(units(&last["detail"]), max);
}

#[test]
fn a_long_tool_name_or_command_keeps_the_activity_line() {
    let (name_max, target_max) = (limit(READER, "AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX"), limit(READER, "AGENT_PLAN_ACTIVITY_TARGET_MAX"));
    let mut collector = Collector::new(json!({}));
    let name = format!("mcp__{}__{}", "server".repeat(8), "action".repeat(8));
    assert!(name.len() > name_max);
    tool(&mut collector, "toolu_mcp", &name, json!({"path":"\u{1F4C1}".repeat(300)}));
    let activity = written(&collector, "codevalanche.agent_plan.v1").pop().expect("the activity")["activity"].clone();
    assert!(name.starts_with(activity["toolName"].as_str().unwrap()));
    assert!(units(&activity["toolName"]) <= name_max, "{} > {name_max}", units(&activity["toolName"]));
    assert_eq!(units(&activity["target"]), 160);
    assert!(units(&activity["target"]) <= target_max, "{} > {target_max}", units(&activity["target"]));
    // An ordinary call is shown as it is.
    let mut plain = Collector::new(json!({}));
    tool(&mut plain, "toolu_plain", "mcp__files__open", json!({"path":"src/a.ts"}));
    assert_eq!(written(&plain, "codevalanche.agent_plan.v1").pop().unwrap()["activity"], json!({"kind":"tool","toolName":"mcp__files__open","target":"src/a.ts"}));
}
