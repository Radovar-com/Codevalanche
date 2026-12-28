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

/// One answer, item by item: `(item, turn, piece)` in; the frames shown, the answer kept.
fn answer(known: &[&str], pieces: &[(&str, &str, &str)]) -> (Vec<(String, String)>, String, String) {
    let mut p = OutputProjector::new(known.iter().map(|key| (*key).to_owned()).collect());
    for (item, turn, piece) in pieces {
        p.push("item/agentMessage/delta", json!({"threadId":"t","turnId":turn,"itemId":item,"delta":piece}));
        p.flush();
    }
    p.finish();
    let shown = p.take_events().iter().filter_map(|event| {
        let frame: Value = serde_json::from_str(event["text"].as_str()?).ok()?;
        Some((frame["itemId"].as_str()?.to_owned(), frame["text"].as_str()?.to_owned()))
    }).collect();
    (shown, p.safe_answer(), p.raw_answer().to_owned())
}

#[test]
fn an_answers_exact_words_are_the_same_shown_and_kept() {
    let escaped = r"\u0034\u0030\u0031";
    let cases: Vec<(&[&str], Vec<String>, String)> = [
        (&[][..], vec!["OPENAI_API_KEY=", "false-r08-", "value", "\nPORT=3000"], "OPENAI_API_KEY=[REDACTED]\nPORT=3000"),
        (&[], vec!["PASSWORD=\"false-value ordinary-tail", "\"\nPORT=3000"], "PASSWORD=\"[REDACTED]\"\nPORT=3000"),
        (&[], vec!["sk-", "r08fal", "se-value"], "[REDACTED]"),
        (&[], vec!["ghp_", "r08fal", "se-value"], "[REDACTED]"),
        (&[], vec!["sk-", "etch of src/lib/a.ts"], "sk-etch of src/lib/a.ts"),
        (&[], vec!["sk-"], "sk-"),
        (&["API_KEY"], vec!["API_", "KEY=false-value"], "[REDACTED]=false-value"),
        (&["abc"], vec!["ab", "cdef"], "[REDACTED]def"),
    ].into_iter().map(|(known, pieces, kept)| (known, pieces.into_iter().map(str::to_owned).collect(), kept.to_owned())).chain([
        (&["401"][..], vec![r#"{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"cred "#.to_owned(), format!(r#"401 rejected","escaped":"{escaped}"}}"#)],
            r#"{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"cred [REDACTED] rejected","escaped":"[REDACTED]"}"#.to_owned()),
    ]).chain([1, 5, 7, 60].into_iter().flat_map(|size| [
        ("- export the key sk-abcdefghijklmnop\n- restart the server", "- export the key [REDACTED]\n- restart the server"),
        ("key ghp_abcdefghijklmnop\n\nParagraph two", "key [REDACTED]\n\nParagraph two"),
    ].map(|(text, kept)| (&[][..], text.as_bytes().chunks(size).map(|piece| String::from_utf8(piece.to_vec()).unwrap()).collect(), kept.to_owned()))))
    .collect();
    for (known, pieces, kept) in cases {
        let (shown, safe, raw) = answer(known, &pieces.iter().map(|piece| ("i", "u", piece.as_str())).collect::<Vec<_>>());
        assert_eq!(shown.iter().map(|(_, text)| text.as_str()).collect::<String>(), kept, "{pieces:?}");
        assert_eq!(safe, kept, "{pieces:?}");
        assert_eq!(raw, pieces.concat());
    }
}

#[test]
fn a_secret_of_one_message_takes_nothing_from_another_message_or_turn() {
    let (shown, safe, raw) = answer(&[], &[
        ("a", "u", "PASSWORD=\"false-value ordinary-tail"), ("b", "u", "ordinary neighbour"),
        ("a", "u", "\"\nPORT=3000"), ("a", "next", "ordinary next turn"),
    ]);
    let of = |item: &str| shown.iter().filter(|(id, _)| id == item).map(|(_, text)| text.as_str()).collect::<String>();
    assert_eq!(of("b"), "ordinary neighbour");
    assert_eq!(of("a"), "PASSWORD=\"[REDACTED]\"\nPORT=3000ordinary next turn");
    assert_eq!(raw, "PASSWORD=\"false-value ordinary-tail\n\nordinary neighbour\n\n\"\nPORT=3000ordinary next turn");
    assert_eq!(safe, "PASSWORD=\"[REDACTED]\n\nordinary neighbour\n\n\"\nPORT=3000ordinary next turn");
}

#[test]
fn an_answer_that_holds_no_key_waits_for_nothing() {
    for (known, pieces) in [(&[][..], ["    ", "ordinary next"]), (&[], [r#"{"id":"plain","#, " invalid ordinary"]), (&["opaque-unrelated-key"], [r#"{"id":"plain","#, r#""status":200}"#])] {
        let mut p = OutputProjector::new(known.iter().map(|key: &&str| (*key).to_owned()).collect());
        for piece in pieces {
            p.push("item/agentMessage/delta", json!({"threadId":"t","turnId":"u","itemId":"i","delta":piece}));
            p.flush();
            let shown: Vec<Value> = p.take_events().iter().filter_map(|event| serde_json::from_str(event["text"].as_str()?).ok()).collect();
            assert_eq!(shown, [json!({"format":"codevalanche.assistant_delta.v1","source":"codex_app_server","itemId":"i","text":piece,"done":false})]);
        }
    }
}

/// A known key goes from the words the person reads; ids, numbers and a tool's own data stay as they came.
#[test]
fn a_known_key_leaves_every_shown_field_of_an_event_and_nothing_else() {
    let (raw, safe) = (format!("ordinary {KNOWN} 401"), "ordinary [REDACTED] 401");
    let action = |text: &str| json!([{"command":text,"id":KNOWN}]);
    let mut rows = vec![
        ("item/started", json!({"item":{"id":KNOWN,"type":"commandExecution","commandActions":action(&raw)}}), json!({"item":{"id":KNOWN,"type":"commandExecution","commandActions":action(safe)}})),
        ("item/started", json!({"item":{"type":"todo_list","items":[{"text":raw,"id":KNOWN}]}}), json!({"item":{"type":"todo_list","items":[{"text":safe,"id":KNOWN}]}})),
        ("error", json!({"error":{"additionalDetails":raw,"httpStatusCode":401}}), json!({"error":{"additionalDetails":safe,"httpStatusCode":401}})),
    ];
    for key in ["text", "content", "title"] {
        rows.push(("turn/plan/updated", json!({"plan":[{key:raw,"ordinal":401}]}), json!({"plan":[{key:safe,"ordinal":401}]})));
    }
    let tool = json!({"item":{"type":"mcpToolCall","items":[{"text":raw}],"commandActions":[{"command":raw}]}});
    rows.push(("item/started", tool.clone(), tool));
    for (method, params, mut expected) in rows {
        expected["type"] = method.into();
        let (_, events) = run("-", &[], Some((method, params)));
        assert_eq!(events, [expected], "{method}");
    }
}
