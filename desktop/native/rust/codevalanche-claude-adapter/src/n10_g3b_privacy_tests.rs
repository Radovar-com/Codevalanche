use super::*;
#[test]
fn n10_g3b_claude_masks_private_values_across_delta_windows() {
    let mut c = Collector::new(json!({"knownSecrets":["synthetic-private-value"]}));
    for piece in ["synthetic-private-", "value"] {
        c.frame(json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":piece}}}));
        c.tick_delta_window();
    }
    let shown = c
        .events
        .iter()
        .filter_map(|e| e["content"]["text"].as_str())
        .collect::<String>();
    assert!(
        !shown.contains("synthetic-private-value"),
        "private environment escaped through assistant deltas: {shown}"
    );
    assert!(shown.contains("[REDACTED]"));
}
