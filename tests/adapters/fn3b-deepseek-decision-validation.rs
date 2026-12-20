use codevalanche_deepseek_launcher::DeepseekProtocol;
use serde_json::json;
#[test]
fn unknown_permission_decision_never_falls_through_to_allow() {
    let mut client = DeepseekProtocol::new(None);
    client.feed(b"{\"method\":\"session/request_permission\",\"id\":1,\"params\":{\"options\":[{\"optionId\":\"allow-once\",\"kind\":\"allow_once\"}]}}\n").unwrap();
    assert!(client.decide(&json!(1), "invalid-decision").is_err());
    assert_eq!(
        client.decide(&json!(1), "deny").unwrap()["result"]["outcome"]["outcome"],
        "cancelled"
    );
}
