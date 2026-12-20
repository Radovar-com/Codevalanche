use super::*;
#[test]
fn thinking_token_ticks_are_not_evidence_but_the_answer_frame_is() {
    let mut collector = Collector::new(json!({}));
    let mut lines = String::new();
    for tick in 1..=20 {
        lines.push_str(&format!("{}\n", json!({"type":"system","subtype":"thinking_tokens","tokens":tick*40,"parent_tool_use_id":null})));
    }
    lines.push_str(&format!("{}\n", json!({"type":"assistant","uuid":"entry-1","parent_tool_use_id":null,"message":{"id":"msg","model":"claude","content":[{"type":"text","text":"Done."}]}})));
    collector.ingest_stdout(&lines);
    let evidence: Vec<&Value> = collector.events.iter().filter(|e| e["type"] == "evidence" && e["kind"] == "stream_json").collect();
    assert!(evidence.iter().all(|e| e["content"]["subtype"] != "thinking_tokens"), "{evidence:?}");
    assert_eq!(evidence.iter().filter(|e| e["content"]["type"] == "assistant").count(), 1);
}
