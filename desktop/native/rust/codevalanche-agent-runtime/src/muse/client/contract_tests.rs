use super::{Client, Context, Out};
use serde_json::{json, Value};
use std::time::Instant;

fn send(client: &mut Client, frame: Value) {
    client.accept(format!("{frame}\n").as_bytes(), Instant::now());
}

fn pending_card() -> (Client, u64) {
    let mut client = Client::new(Context { run_id: "run".into(), connection_id: "fixture".into() }).unwrap();
    client.initialized = true;
    client.session_started(Ok(json!({"session":{"sessionId":"s","status":"idle","activeTurnId":null},"viewCursor":"1"}))).unwrap();
    let (id, line) = client.prompt("test", Instant::now()).unwrap();
    let start: Value = serde_json::from_str(&line).unwrap();
    send(&mut client, json!({"jsonrpc":"2.0","id":id,"result":{
        "commandId":start["params"]["commandId"],"turnId":"t","status":"accepted",
        "disposition":"started","startedNewTurn":true}}));
    send(&mut client, json!({"jsonrpc":"2.0","method":"item/started","params":{"sessionId":"s",
        "item":{"kind":"agentMessage","itemId":"msg","turnId":"t","status":"inProgress","revision":1}}}));
    for part in ["ab", "cd"] {
        send(&mut client, json!({"jsonrpc":"2.0","method":"item/delta",
            "params":{"sessionId":"s","itemId":"msg","field":"text","delta":part}}));
    }
    send(&mut client, json!({"jsonrpc":"2.0","method":"item/started","params":{"sessionId":"s",
        "item":{"kind":"toolCall","itemId":"i","turnId":"t","status":"inProgress","revision":1,
            "callId":"c","tool":"shell","args":"{}","approvalId":"a"}}}));
    send(&mut client, json!({"jsonrpc":"2.0","method":"approval/requested","params":{
        "sessionId":"s","turnId":"t","itemId":"i","approvalId":"a","toolName":"shell",
        "toolCallId":"c","rawArgs":"{}","currentRequirementId":{"approvalId":"a","sourceIndex":1},
        "availableChoices":[{"choiceId":"no","decision":"denied","scope":"once"}]}}));
    let out = client.take_out();
    let [Out::Accepted(_), Out::Text { delta: a, .. }, Out::Text { delta: b, .. },
        Out::ToolCall(_), Out::Approval { key, .. }] = out.as_slice() else { panic!("{out:?}") };
    assert_eq!((a.as_str(), b.as_str()), ("ab", "cd"));
    (client, *key)
}

#[test]
fn invalid_update_withdraws_once_before_stop_and_ignores_late_answers() {
    let (mut client, key) = pending_card();
    send(&mut client, json!({"jsonrpc":"2.0","method":"approval/updated","params":{
        "sessionId":"s","approvalId":"a","currentRequirementId":{"approvalId":"a","sourceIndex":2},
        "availableChoices":[]}}));
    client.approval_decided(key, Some(("no".into(), None)));
    client.cancel(Instant::now());
    let out = client.take_out();
    let [Out::Withdraw(seq), Out::Write(line)] = out.as_slice() else { panic!("{out:?}") };
    assert_eq!(*seq, key);
    assert_eq!(serde_json::from_str::<Value>(line).unwrap()["method"], "turn/cancel");
}

#[test]
fn unoffered_choice_sends_denial_and_repeated_resolution_withdraws_once() {
    let (mut client, key) = pending_card();
    client.approval_decided(key, Some(("unknown".into(), None)));
    for _ in 0..2 {
        send(&mut client, json!({"jsonrpc":"2.0","method":"approval/resolved",
            "params":{"sessionId":"s","approvalId":"a"}}));
    }
    let out = client.take_out();
    let [Out::Write(line), Out::Withdraw(seq)] = out.as_slice() else { panic!("{out:?}") };
    let frame: Value = serde_json::from_str(line).unwrap();
    assert_eq!(frame["method"], "approval/decide");
    assert_eq!(frame["params"]["choiceId"], "no");
    assert_eq!(*seq, key);
}

#[test]
fn same_stage_replacement_is_answered_only_by_its_new_key() {
    let (mut client, old) = pending_card();
    send(&mut client, json!({"jsonrpc":"2.0","method":"approval/updated","params":{
        "sessionId":"s","approvalId":"a","currentRequirementId":{"approvalId":"a","sourceIndex":1},
        "availableChoices":[{"choiceId":"new","decision":"denied","scope":"once"}]}}));
    let out = client.take_out();
    let [Out::Withdraw(seq), Out::Approval { key, .. }] = out.as_slice() else { panic!("{out:?}") };
    assert_eq!(*seq, old);
    assert_ne!(*key, old);
    client.approval_decided(old, None);
    assert!(client.take_out().is_empty());
    client.approval_decided(*key, None);
    let out = client.take_out();
    let [Out::Write(line)] = out.as_slice() else { panic!("{out:?}") };
    assert_eq!(serde_json::from_str::<Value>(line).unwrap()["params"]["choiceId"], "new");
}
