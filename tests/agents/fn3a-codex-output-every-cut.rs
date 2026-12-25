//! A command's output and the reasoning arrive in pieces: a key cut between
//! two of them is not shown, and the rest is shown whole and in order.
use codevalanche_codex_adapter::OutputProjector;
use serde_json::{json, Value};

const KNOWN: &str = "opaque-known-value";

fn run(method: &str, pieces: &[&str], end: Option<(&str, Value)>) -> (Vec<String>, Vec<Value>) {
    let mut p = OutputProjector::new(vec![KNOWN.into()]);
    for (at, piece) in pieces.iter().enumerate() {
        p.advance(at as u64 * 200);
        p.push(method, json!({"threadId":"t","turnId":"u","itemId":"i","delta":piece}));
        p.flush();
    }
    if let Some((method, params)) = end {
        p.push(method, params);
    }
    p.finish();
    let events: Vec<Value> = p.take_events().iter().map(|event| {
        let entry: Value = serde_json::from_str(event["entry"]["content"].as_str().unwrap()).unwrap();
        entry["raw"].clone()
    }).collect();
    let shown = events.iter().filter(|event| event["type"] == method).map(|event| event["delta"].as_str().unwrap().to_owned()).collect();
    (shown, events)
}

#[test]
fn a_key_cut_anywhere_in_a_commands_output_or_reasoning_is_never_shown() {
    let body = "aB3xQ9mK2pL7vR4t".repeat(6);
    let key_block = |kind: &str| format!("-----BEGIN {kind}-----\n{}\n-----END {kind}-----", &body[..64]);
    let cases = [
        (format!("sk-proj-{}", &body[..64]), &body[50..64]),
        (format!("sk-ant-api03-{}", &body[..90]), &body[70..90]),
        (format!("sk-or-v1-{}", &body[..64]), &body[50..64]),
        (format!("xai-{}", &body[..80]), &body[60..80]),
        (format!("AIza{}", &body[..35]), &body[21..35]),
        (format!("ghp_{}", &body[..36]), &body[22..36]),
        ("OPENAI_API_KEY=plain-invented-value".to_owned(), "invented"),
        ("PASSWORD=\"two invented words\"".to_owned(), "invented"),
        (KNOWN.to_owned(), "known"),
        (format!("eyJ{}.eyJ{}.{}", &body[..30], &body[..30], &body[50..90]), &body[70..84]),
        (format!("Authorization: Bearer {}", &body[..48]), &body[30..44]),
        (format!("postgres://app:{}@db.example.test/main", &body[..32]), &body[16..30]),
        (format!("{{\"db_password\": \"{}\"}}", &body[..32]), &body[16..30]),
        (format!("sk_test_{}", &body[..24]), &body[10..22]),
        (format!("dop_v1_{}", &body[..64]), &body[40..60]),
        (key_block("PRIVATE KEY"), &body[50..64]),
        (key_block("OPENSSH PRIVATE KEY"), &body[50..64]),
    ];
    let mut cuts = 0;
    for method in ["item/commandExecution/outputDelta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta"] {
        for (secret, telling) in &cases {
            let text = format!("Reading .env\n{secret}\nall done: 3 files\n");
            for cut in 1..text.len() {
                cuts += 1;
                let (shown, _) = run(method, &[&text[..cut], &text[cut..]], None);
                let all = shown.concat();
                assert!(!all.contains(telling), "{method} {}… cut at {cut}: {all}", &secret[..5]);
                assert!(all.starts_with("Reading .env\n") && all.ends_with("\nall done: 3 files\n"), "{method} cut at {cut}: {all}");
            }
            // Character by character.
            let single: Vec<&str> = text.split("").filter(|c| !c.is_empty()).collect();
            let all = run(method, &single, None).0.concat();
            assert!(!all.contains(telling) && all.ends_with("\nall done: 3 files\n"), "{method} {}…: {all}", &secret[..5]);
        }
    }
    assert!(cuts > 3_000, "{cuts}");
}

#[test]
fn an_answer_shows_no_token_bearer_or_url_password_wherever_it_is_cut() {
    let body = "aB3xQ9mK2pL7vR4t".repeat(6);
    let telling = &body[16..30];
    for secret in [
        format!("eyJ{}.eyJ{}.{}", &body[..30], &body[..30], &body[..40]),
        format!("Bearer {}", &body[..48]),
        format!("https://robot:{}@git.example.test/x", &body[..32]),
        format!("{{\"password\": \"{}\"}}", &body[..32]),
    ] {
        let text = format!("Here it is: {secret}\nand all done.");
        for cut in 1..text.len() {
            let mut p = OutputProjector::new(vec![KNOWN.into()]);
            for piece in [&text[..cut], &text[cut..]] {
                p.push("item/agentMessage/delta", json!({"threadId":"t","turnId":"u","itemId":"i","delta":piece}));
                p.flush();
            }
            let safe = p.safe_answer();
            let shown: String = p.take_events().iter().filter_map(|event| {
                let frame: Value = serde_json::from_str(event["text"].as_str()?).ok()?;
                frame["text"].as_str().map(str::to_owned)
            }).collect();
            assert!(shown.starts_with("Here it is: ") && shown.ends_with("\nand all done."), "cut at {cut}: {shown}");
            assert!(!shown.contains(telling), "cut at {cut}: {shown}");
            assert_eq!(shown, safe, "cut at {cut}: the answer kept is the one shown");
            assert_eq!(p.raw_answer(), text);
        }
    }
    // The same text in a finished item.
    let done = json!({"threadId":"t","turnId":"u","item":{"id":"i","type":"commandExecution","command":format!("psql postgres://app:{}@db/main", &body[..32]),"aggregatedOutput":format!("Bearer {}", &body[..48])}});
    let (_, events) = run("item/commandExecution/outputDelta", &[], Some(("item/completed", done)));
    assert!(!events.last().unwrap().to_string().contains(telling), "{events:?}");
}

#[test]
fn ordinary_output_is_shown_at_once_whole_and_before_what_follows_it() {
    let method = "item/commandExecution/outputDelta";
    let pieces = ["   Compiling app v1.2.0\n", "warning: unused\n12% ", "done, see src/lib.rs\n", "TOTAL"];
    let done = json!({"threadId":"t","turnId":"u","item":{"id":"i","type":"commandExecution","command":"cargo build","aggregatedOutput":pieces.concat()}});
    let (shown, events) = run(method, &pieces, Some(("item/completed", done)));
    assert_eq!(shown.concat(), pieces.concat());
    assert_eq!(shown[..3], pieces[..3], "a piece waited");
    assert_eq!(events.last().unwrap()["type"], "item/completed");

    // The end of the turn, or of the process, also shows what waited.
    let turn = json!({"threadId":"t","turn":{"id":"u","status":"completed"}});
    let (shown, events) = run(method, &["value sk-"], Some(("turn/completed", turn)));
    assert_eq!(shown.concat(), "value sk-");
    assert_eq!(events.last().unwrap()["type"], "turn/completed");
    assert_eq!(run(method, &["value sk-"], None).0.concat(), "value sk-");
}

#[test]
fn code_that_holds_no_key_stays_in_an_answer_wherever_it_is_cut() {
    for code in ["max_token=4096", "f(max_token=4096, x=1)", "CSRF_TOKEN=csrf_token(request)", "connect(user, password=\"\", port=1)",
        "password = request.form.password", "def login(user, password=None):"] {
        let text = format!("Here it is:\n{code}\nand all done.");
        for cut in 1..text.len() {
            let mut p = OutputProjector::new(vec![KNOWN.into()]);
            for piece in [&text[..cut], &text[cut..]] {
                p.push("item/agentMessage/delta", json!({"threadId":"t","turnId":"u","itemId":"i","delta":piece}));
            }
            assert_eq!(p.safe_answer(), text, "cut at {cut}");
        }
    }
    // The same names with a value still hide it.
    for (text, value) in [("max_token=hunter2x9", "hunter"), ("password=None7hunter):", "hunter"), ("access_token=482913", "4829")] {
        for cut in 1..text.len() {
            let mut p = OutputProjector::new(vec![KNOWN.into()]);
            for piece in [&text[..cut], &text[cut..]] {
                p.push("item/agentMessage/delta", json!({"threadId":"t","turnId":"u","itemId":"i","delta":piece}));
            }
            assert!(!p.safe_answer().contains(value), "{text} cut at {cut}: {}", p.safe_answer());
        }
    }
}
