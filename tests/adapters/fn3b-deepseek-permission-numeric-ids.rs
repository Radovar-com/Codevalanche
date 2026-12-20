use codevalanche_deepseek_launcher::DeepseekProtocol;
use serde_json::json;
#[test]
fn equivalent_javascript_numeric_ids_cannot_replace_a_pending_permission() {
    for (first, second) in [
        ("1", "1.0"),
        ("0", "-0"),
        ("1e2", "100"),
        ("9007199254740992", "9007199254740993"),
    ] {
        let mut client = DeepseekProtocol::new(None);
        let frame = |id: &str| {
            format!("{{\"method\":\"session/request_permission\",\"id\":{id},\"params\":{{}}}}\n")
        };
        client.feed(frame(first).as_bytes()).unwrap();
        assert!(
            client.feed(frame(second).as_bytes()).is_err(),
            "{first} vs {second}"
        );
        assert!(client.decide(&json!(1), "allow_once").is_err());
    }
}
