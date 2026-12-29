//! What a failure says keeps no secret that only its name gives away, and an
//! ordinary message stays as it was written.
use codevalanche_agent_durable_writer::masking::mask_event;
use serde_json::{json, Value};

fn event(kind: &str, payload: Value) -> Value {
    json!({"v":1,"runId":"r","seq":3,"kind":kind,"payload":payload})
}
fn failure(words: &str) -> String {
    let failed = mask_event(&event("tool.failed", json!({"error":{"code":"native","message":words}})), "k").unwrap();
    let ended = mask_event(&event("run.failed", json!({"reason":words})), "k").unwrap();
    assert_eq!(failed["payload"]["error"]["message"], ended["payload"]["reason"]);
    ended["payload"]["reason"].as_str().unwrap().to_owned()
}

#[test]
fn a_secret_known_only_by_its_name_is_hidden_in_a_failure() {
    for (words, secret) in [
        ("provider crashed with OPENAI_API_KEY=sk-secret", "sk-secret"),
        ("TOKEN=abcdef; exit 1", "abcdef"),
        ("env SECRET = plainword rest", "plainword"),
        ("export JWT_SECRET='two words' failed", "two words"),
        ("SECRET=\"cut off here", "cut off"),
        ("TOKEN=Bearer abc12", "abc12"),
        ("GET /a?access_token=q1w2e3 refused", "q1w2e3"),
        ("login failed, password: hunter2", "hunter2"),
        ("user: ana\npassword: correcthorse\nhost: db", "correcthorse"),
        ("x-api-key: 9f8e7d6c rejected", "9f8e7d6c"),
        (r#"sent {"token":"plainword","n":1}"#, "plainword"),
        (r#"sent {\"client_secret\":\"plainword\"}"#, "plainword"),
        (concat!("SECRET=-----BEGIN", " PRIVATE KEY-----\nMIIEBodyWithNoEnd"), "MIIEBodyWithNoEnd"),
    ] {
        let shown = failure(words);
        assert!(!shown.contains(secret) && shown.contains("…[masked·"), "{words} -> {shown}");
        assert_eq!(failure(&shown), shown, "masked twice");
    }
    let shown = failure("TOKEN=getToken(); SECRET=settings.SECRET; done");
    assert!(shown.starts_with("TOKEN=…[masked·") && shown.contains("; SECRET=…[masked·") && shown.ends_with("; done"), "{shown}");
    let long = format!("{}TOKEN=abcdef", "word_".repeat(200_000));
    assert!(!failure(&long).contains("abcdef"), "a long message is masked, not refused");
}

/// Output quoted by a failure can name a value on every line; the run waits for these words to be written.
#[test]
fn a_long_failure_with_a_name_before_every_value_does_not_hold_up_the_run() {
    let long = format!("{}TOKEN=abcdef", "token: abc ".repeat(40_000));
    let started = std::time::Instant::now();
    assert!(!failure(&long).contains("abcdef"));
    // Reading the text again for each name took 50 seconds here.
    assert!(started.elapsed().as_secs() < 15, "{:?}", started.elapsed());
}

#[test]
fn an_ordinary_failure_message_stays_as_it_was_written() {
    for words in [
        "token limit exceeded",
        "password is wrong",
        "Invalid token: expired",
        "password: required",
        "wrong password: try again in 5 minutes",
        "max_tokens=4096 is over the limit, tokens: 120000",
        "Unexpected token: foo2bar",
        "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON",
        "expected secret::Key2 in scope",
        "set OPENAI_API_KEY=$OPENAI_API_KEY or TOKEN=<your token>",
        "TOKEN=[REDACTED] was refused",
        "approval_rejected:fs.write",
        "Enter password:\n3 attempts left",
    ] {
        assert_eq!(failure(words), words);
    }
}

#[test]
fn only_what_a_failure_says_is_masked_by_name() {
    let words = "TOKEN=plainword and secret: hunter2";
    for kind in ["tool.stdout", "tool.resolved", "tool.requested", "evidence.added", "tool.failed"] {
        let other = event(kind, json!({"chunk":words,"kind":"summary","content":words,"input":{"prompt":words},"output":{"assistantMessage":words}}));
        assert_eq!(mask_event(&other, "k").unwrap(), other, "{kind}");
    }
}
