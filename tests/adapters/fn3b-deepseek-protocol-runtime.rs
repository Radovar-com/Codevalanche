use codevalanche_deepseek_launcher::DeepseekProtocol;
use serde_json::json;
#[test]
fn approval_does_not_block_streaming_and_is_consumed_once() {
    let mut client = DeepseekProtocol::new(Some("r"));
    client
        .request("session/prompt", json!({"sessionId":"s","prompt":[]}))
        .unwrap();
    let events=client.feed(b"{\"id\":\"p\",\"method\":\"session/request_permission\",\"params\":{\"options\":[{\"optionId\":\"opaque\",\"kind\":\"allow_once\"}]}}\n{\"method\":\"session/update\",\"params\":{\"update\":{\"content\":{\"text\":\"still streaming\"}}}}\n").unwrap();
    assert_eq!(events[0]["kind"], "permission");
    assert_eq!(events[1]["kind"], "stdout");
    let response = client.decide(&json!("p"), "allow_session").unwrap();
    assert_eq!(response["result"]["outcome"]["optionId"], "opaque");
    assert!(client.decide(&json!("p"), "deny").is_err());
}
#[test]
fn failure_settles_prompt_and_pending_approval_without_accepting_late_text() {
    let mut client = DeepseekProtocol::new(None);
    client.request("session/prompt", json!({})).unwrap();
    assert_eq!(client.fail("cancelled")[0]["kind"], "error");
    assert!(client.request("initialize", json!({})).is_err());
    assert!(client.feed(b"{\"method\":\"session/update\",\"params\":{\"update\":{\"content\":{\"text\":\"late\"}}}}\n").is_err());
}
