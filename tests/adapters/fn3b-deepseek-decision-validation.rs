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

/// The answer the harness gets when it asked with `options` and the person (or the end of the run) said `decision`.
fn answered(options: &[&str], decision: &str) -> serde_json::Value {
    let mut client = DeepseekProtocol::new(None);
    let options: Vec<_> = options.iter().map(|id| json!({"optionId":id,"kind":id})).collect();
    let request = json!({"jsonrpc":"2.0","id":7,"method":"session/request_permission",
        "params":{"options":options,"toolCall":{"title":"Write src/main.ts","kind":"edit"}}});
    let events = client.feed(format!("{request}\n").as_bytes()).unwrap();
    // The question is handed over, never answered from the permission mode.
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["kind"], "permission");
    let answer = client.decide(&json!(7), decision).unwrap();
    assert_eq!(answer["id"], 7);
    answer["result"]["outcome"].clone()
}

#[test]
fn a_decision_never_becomes_more_than_the_person_gave() {
    let once = ["allow_once", "reject_once"];
    let always = ["allow_always", "allow_once", "reject_once"];
    let option = |id: &str| json!({"outcome":"selected","optionId":id});
    assert_eq!(answered(&once, "allow_once"), option("allow_once"));
    assert_eq!(answered(&once, "deny"), option("reject_once"));
    // This harness has no standing allow: "allow always" is one allow.
    assert_eq!(answered(&always, "allow_session"), option("allow_once"));
    // No one-time allow offered: nothing is granted, the standing allow least of all.
    assert_eq!(answered(&["allow_always", "reject_once"], "allow_once"), json!({"outcome":"cancelled"}));
    // A refusal may be a broader refusal.
    assert_eq!(answered(&["allow_once", "reject_always"], "deny"), option("reject_always"));
    // An approval that failed is an answer, and never an allow.
    assert_eq!(answered(&once, "throw"), option("reject_once"));
}
