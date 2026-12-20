use super::*;
#[test]
fn persisted_activity_and_ordered_refusals_match_policy() {
    let row:Json=serde_json::from_str(r#"{"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-10-29T00:00:00.000Z","pinned":true,"lastActivityId":"x","readAt":null}"#).unwrap();
    let now = chrono::DateTime::parse_from_rfc3339("2026-10-29T00:00:00Z")
        .unwrap()
        .timestamp_millis();
    assert_eq!(
        skip_reason(&row, now, 7, true, false, false, false),
        Some("active_run")
    );
    assert_eq!(
        skip_reason(&row, now, 7, false, false, true, false),
        Some("queued_prompts")
    );
    assert_eq!(
        skip_reason(&row, now, 7, false, false, false, false),
        Some("unread")
    );
    assert_eq!(activity(&row).unwrap().0, "2026-01-01T00:00:00.000Z");
}
