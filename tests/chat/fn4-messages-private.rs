use super::*;

#[test]
fn typed_import_message_survives_isolated_surrogates_and_schema_defaults() {
    let raw = r#"{"id":"m","conversationId":"c","role":"user","title":"\ud800","body":"keep\udfff","createdAt":"2026-10-29T00:00:00.000Z"}"#;
    let message: Message = serde_json::from_str(raw).unwrap();
    assert_eq!(message.title.units(), &[0xd800]);
    let json = serde_json::to_string(&message).unwrap();
    assert!(json.contains(r#""body":"keep\udfff""#));
    assert!(
        json.contains(r#""modelId":"","originConversationId":null,"runId":null,"runStatus":null"#)
    );
}

#[test]
fn dedupe_runs_to_fixpoint_and_owner_terminal_beats_late_fallback() {
    let mut owner = sample("desktop-run-assistant:r", "assistant", "final");
    owner.run_id = Some("r".into());
    owner.extra.insert("runtimeProvenance".into(), serde_json::json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":"r","role":"assistant","projectionCompleted":true}));
    let mut stale = sample("fallback", "assistant", "stale");
    stale.run_id = Some("r".into());
    let result = dedupe(vec![owner.clone(), stale]);
    assert_eq!(result, vec![owner]);
    let mut a = sample("a", "user", "A");
    a.run_id = Some("r".into());
    let b = sample("b", "user", "B");
    let mut c = sample("a", "user", "C");
    c.run_id = Some("r2".into());
    let mut d = sample("b", "user", "D");
    d.run_id = Some("r2".into());
    let survivors = dedupe(vec![a, b, c, d]);
    // The actual TS fixpoint eliminates both crossed aliases, leaving the last row.
    assert_eq!(survivors.len(), 1);
    assert_eq!(survivors[0].id, "b");
}

fn sample(id: &str, role: &str, body: &str) -> Message {
    serde_json::from_value(serde_json::json!({"id":id,"conversationId":"c","role":role,"title":"t","body":body,"createdAt":"2026-10-29T00:00:00.000Z"})).unwrap()
}

#[test]
fn steer_marks_survive_final_answer_rewrite_and_keep_utf16_lead() {
    let mut streamed = sample("a", "assistant", "Before steer.\n\nFinal answer");
    streamed.extra.insert(
        "steerSegments".into(),
        serde_json::json!([{"steerMessageId":"desktop-run-steer:r:s","at":15}]),
    );
    let mut final_answer = sample("a", "assistant", "Final answer");
    annotations::carry(&mut final_answer, &streamed);
    assert_eq!(
        final_answer.steer_segment_lead.as_ref().unwrap(),
        "Before steer.\n\n"
    );
    assert_eq!(final_answer.extra["steerSegments"][0]["at"], 15);
    let raw = r#"{"id":"m","conversationId":"c","role":"assistant","title":"t","body":"end","createdAt":"2026-10-29T00:00:00.000Z","steerSegmentLead":"\ud800"}"#;
    let message: Message = serde_json::from_str(raw).unwrap();
    assert_eq!(
        message.steer_segment_lead.as_ref().unwrap().units(),
        &[0xd800]
    );
    assert!(serde_json::to_string(&message)
        .unwrap()
        .contains(r#""steerSegmentLead":"\ud800""#));
}
