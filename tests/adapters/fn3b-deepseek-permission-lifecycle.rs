use codevalanche_deepseek_launcher::DeepseekProtocol;
use serde_json::json;
#[test]
fn duplicate_permission_id_cannot_rebind_an_existing_human_decision() {
    let mut client = DeepseekProtocol::new(None);
    let request=b"{\"method\":\"session/request_permission\",\"id\":\"p\",\"params\":{\"options\":[{\"optionId\":\"first\",\"kind\":\"allow_once\"}]}}\n";
    client.feed(request).unwrap();
    assert!(client.feed(request).is_err());
    assert!(client.decide(&json!("p"), "allow_once").is_err());
}
#[test]
fn malformed_utf8_invalidates_every_pending_permission() {
    let mut client = DeepseekProtocol::new(None);
    client
        .feed(b"{\"method\":\"session/request_permission\",\"id\":1,\"params\":{}}\n")
        .unwrap();
    assert!(client.feed(b"\xff\n").is_err());
    assert!(client.decide(&json!(1), "deny").is_err());
}
