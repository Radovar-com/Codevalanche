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
/// V13: a vendor key cut at any character between two windows is never shown,
/// and what follows it, or stands before a tool, is there and in its place.
#[test]
fn a_vendor_key_cut_between_delta_windows_is_never_shown() {
    let text = |id: &str, text: &str| json!({"type":"assistant","message":{"id":id,"content":[{"type":"text","text":text}]}});
    let piece = |text: &str| json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":text}}});
    let shown = |events: &[Value]| events.iter().filter_map(|e| e["content"]["text"].as_str()).collect::<String>();
    for (prefix, length) in [("sk-ant-api03-", 90), ("xai-", 80), ("AIza", 35), ("sk-", 48)] {
        let body: String = "aB3xQ9mK2pL7vR4t".chars().cycle().take(length).collect();
        let whole = format!("Use {prefix}{body} and then go on.");
        for cut in 1..whole.len() {
            let mut c = Collector::new(json!({}));
            c.frame(json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"a"}}}));
            for part in [&whole[..cut], &whole[cut..]] {
                c.frame(piece(part));
                c.tick_delta_window();
            }
            c.frame(text("a", &whole));
            c.finalize();
            let shown = shown(&c.events);
            assert!(!shown.contains(&body[length - 10..]), "{prefix} cut at {cut}: {shown}");
            assert!(shown.starts_with("Use ") && shown.ends_with(" and then go on."), "{shown}");
        }
    }
    // A name whose value never came waits, and is shown before the tool and at the end.
    let mut c = Collector::new(json!({}));
    c.frame(text("a", "Set TOKEN="));
    c.frame(json!({"type":"assistant","message":{"id":"a","content":[{"type":"tool_use","id":"t","name":"Bash","input":{"command":"ls"}}]}}));
    let tool = c.events.iter().position(|e| e["kind"] == "summary").unwrap();
    assert_eq!(shown(&c.events[..tool]), "Set TOKEN=");
    c.frame(text("b", "Then sk-"));
    c.frame(text("c", "Last sk-"));
    c.finalize();
    assert_eq!(shown(&c.events), "Set TOKEN=Then sk-Last sk-");
}
