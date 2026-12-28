//! Public text, file names and byte limits at the cross-provider boundary.
use super::*;

fn message(n: usize, body: &str) -> Value {
    json!({
        "id":format!("id-{n:06}"), "runId":format!("r{n}"), "role":"assistant",
        "createdAt":format!("2026-12-10T01:{:02}:{:02}.000Z", n/60, n%60),
        "body":body, "nativeAccepted":true,
        "destination":{"harnessId":"claude-code","driverId":"anthropic-cli","connectionId":"private-source"}
    })
}
fn input(messages: Vec<Value>, window: u64) -> Value {
    json!({
        "messages":messages, "windowTokens":window, "compactCrossSessionHandoff":true,
        "currentPrompt":"NEXT-ONLY", "currentRunId":"current",
        "destination":{"harnessId":"codex","driverId":"codevalanche-local","connectionId":"private-target"}
    })
}

#[test]
fn switch_scrubs_before_excerpting_and_excludes_internal_data() {
    let digits = "1234567890".repeat(9);
    let pem_label = "PRIVATE KEY";
    let mut m = message(0, &format!("Keep this.\nAuthorization: Bearer synthetic-auth\nAPI_KEY=synthetic-key\n\
        <codevalanche_typed_memory>synthetic-private</codevalanche_typed_memory>\n\
        github_pat_{digits}\n\
        -----BEGIN {pem_label}-----\nsynthetic-pem\n-----END {pem_label}-----\n\
        {{\"nativeSessionId\":\"synthetic-session\",\"runId\":\"synthetic-run\"}}\nLast line."));
    m["changedPaths"] = json!([
        "src/main.rs",
        "../other/private.rs",
        ".env",
        "C:\\other\\private.rs"
    ]);
    let mut internal = message(1, "synthetic-tool");
    internal["role"] = json!("tool");
    let mut wrong = message(2, "synthetic-current");
    wrong["runId"] = json!("current");
    let mut rejected = message(3, "synthetic-failed");
    rejected["nativeAccepted"] = json!(false);
    for window in [200_000, 4096] {
        let mut rows = vec![m.clone(), internal.clone(), wrong.clone(), rejected.clone()];
        if window == 4096 {
            rows.push(message(4, &"Huge block. ".repeat(600)));
        }
        let built = build(&input(rows, window)).unwrap();
        let context = text(&built["context"]);
        assert!(context.contains("Keep this.") && context.contains("src/main.rs"));
        for private in [
            "synthetic-",
            "github_pat_",
            "private",
            ".env",
            "NEXT-ONLY",
            "nativeSessionId",
            "runId",
        ] {
            assert!(!context.contains(private), "leaked marker {private}");
        }
    }
}

#[test]
fn switch_reserves_early_decision_progress_file_and_question_under_pressure() {
    let mut first = message(0, "Start.\nDecision: keep amber-410.\nDone: migration M12 applied once.\nOpen: keep the archive?\nEnd.");
    first["changedPaths"] = json!(["src/transfer.rs"]);
    let mut rows = vec![first];
    for n in 1..81 {
        rows.push(message(n, &format!("Noise {n}. {}", "bulk ".repeat(400))));
    }
    rows.push(message(81, "Most recent exchange."));
    for window in [4096, 16_384, 200_000] {
        let built = build(&input(rows.clone(), window)).unwrap();
        let context = text(&built["context"]);
        eprintln!(
            "window={window} history_bytes={} context_bytes={} limit={}",
            Value::Array(rows.clone()).to_string().len(),
            context.len(),
            built["budgetTokens"]
        );
        for fact in [
            "amber-410",
            "M12",
            "src/transfer.rs",
            "keep the archive?",
            "Most recent exchange.",
        ] {
            assert_eq!(context.matches(fact).count(), 1, "{fact}");
        }
        assert!(context.len() <= built["budgetTokens"].as_u64().unwrap() as usize);
    }
}

#[test]
fn switch_never_overruns_even_with_many_long_unicode_paths() {
    let rows = (0..70)
        .map(|n| {
            let mut m = message(n, &"🟩".repeat(900));
            m["changedPaths"] = json!([format!("src/{n}/{}.rs", "履".repeat(150))]);
            m
        })
        .collect::<Vec<_>>();
    for window in [512, 1100, 1300, 2048, 4096, 16_384, 200_000] {
        let built = build(&input(rows.clone(), window)).unwrap();
        let size = text(&built["context"]).len();
        let cap = built["budgetTokens"].as_u64().unwrap() as usize;
        assert!(size <= cap, "window={window} size={size} cap={cap}");
        assert_eq!(
            built["coveredMessageIds"].as_array().unwrap().len()
                + built["omittedMessages"].as_u64().unwrap() as usize,
            rows.len()
        );
        if size == 0 {
            assert_eq!(built["coveredMessageIds"], json!([]));
        }
    }
}

#[test]
fn switch_fits_the_whole_envelope_including_the_file_digest() {
    let rows = (0..70)
        .map(|n| {
            let mut m = message(n, &"long ".repeat(600));
            m["changedPaths"] = json!([format!("src/{n}/{}.rs", "履".repeat(120))]);
            m
        })
        .collect::<Vec<_>>();
    let built = build(&input(rows, 4096)).unwrap();
    let size = text(&built["context"]).len();
    let cap = built["budgetTokens"].as_u64().unwrap() as usize;
    assert!(size <= cap, "file digest crosses budget: {size} > {cap}");
}

#[test]
fn switch_retries_unseen_facts_without_replaying_delivered_rows() {
    let mut input = input(
        (0..30)
            .map(|n| message(n, &format!("Confirmed fact {n}.")))
            .collect(),
        2048,
    );
    let first = build(&input).unwrap();
    let missing = first["omittedMessages"].as_u64().unwrap();
    assert!(missing > 0 && missing < 30);
    let destination = input["destination"].clone();
    let mut sent = message(31, "already sent");
    sent["role"] = json!("user");
    sent["destination"] = destination;
    sent["delivery"] = json!({
        "format":"codevalanche.conversation_handoff_delivery.v2",
        "through":first["through"], "coveredMessageIds":first["coveredMessageIds"],
        "nativeSessionId":session_key("local-session"),
    });
    input["messages"].as_array_mut().unwrap().push(sent);
    input["nativeSessionId"] = json!("local-session");
    input["windowTokens"] = json!(200_000);
    let second = build(&input).unwrap();
    assert_eq!(second["pendingMessages"], missing);
    assert_eq!(second["omittedMessages"], 0);
    for id in first["coveredMessageIds"].as_array().unwrap() {
        assert!(!second["coveredMessageIds"].as_array().unwrap().contains(id));
    }
}

#[test]
fn switch_keeps_the_original_decision_and_latest_question_among_many_file_updates() {
    let mut rows = vec![message(0, "Decision: keep amber-410.")];
    for n in 1..=2000 {
        let mut m = message(
            n,
            &format!("Done: checked batch {n}.\n{}", "bulk ".repeat(400)),
        );
        m["changedPaths"] = json!([format!("src/model-{n}.rs")]);
        rows.push(m);
    }
    rows.push(message(2001, "Open: allow a reversal?"));
    let input = input(rows, 4096);
    let start = std::time::Instant::now();
    let result = build(&input).unwrap();
    let context = text(&result["context"]);
    eprintln!(
        "2002 rows; elapsed_ms={} bytes={} pending={} covered={}",
        start.elapsed().as_millis(),
        context.len(),
        result["pendingMessages"],
        result["coveredMessageIds"].as_array().unwrap().len()
    );
    for fact in [
        "amber-410",
        "allow a reversal?",
        "checked batch 2000",
        "src/model-2000.rs",
    ] {
        assert_eq!(context.matches(fact).count(), 1, "{fact}");
    }
    assert!(context.len() <= 1024);
}

#[test]
fn switch_excludes_nested_history_and_unclosed_internal_blocks() {
    let m = message(0, "[Earlier conversation history]\nold duplicate\n[End of earlier conversation history]\nVisible result.\n\
        <codevalanche_typed_memory>\n<codevalanche_compacted_context>private</codevalanche_compacted_context>\ninner secret\n</codevalanche_typed_memory>\n\
        <system-reminder>\ninternal instructions");
    let result = build(&input(vec![m], 4096)).unwrap();
    let context = text(&result["context"]);
    assert_eq!(context.matches("[Earlier conversation history]").count(), 1);
    assert!(context.contains("Visible result."));
    for hidden in [
        "old duplicate",
        "private",
        "inner secret",
        "internal instructions",
    ] {
        assert!(!context.contains(hidden), "{hidden}");
    }
}

#[test]
fn switch_does_not_repeat_an_instruction_inside_a_single_excerpt() {
    let mut m = message(
        0,
        &format!(
            "Task: check the draft once. Wait for consent.\n{}\nOpen: is EUR final?",
            "irrelevant ".repeat(600)
        ),
    );
    m["role"] = json!("user");
    let result = build(&input(vec![m], 4096)).unwrap();
    let context = text(&result["context"]);
    assert_eq!(context.matches("check the draft once").count(), 1);
    assert_eq!(context.matches("is EUR final?").count(), 1);
}

#[test]
fn switch_rejects_split_secrets_and_technical_fields_but_keeps_public_facts() {
    let m = message(
        0,
        "Decision: keep EUR.\n\
        {\"driverId\":\"internal-driver\", \"harnessId\":\"internal-client\"}\n\
        workspaceRootRef=local:/internal-root\n\
        {\"userId\":\"internal-user\"}\n\
        \"client_secret\":\n  \"internal-value\",\n\
        DB_PASSWORD: |\n  internal-password\n  internal-password-line-two\n\
        Done: checked totals.",
    );
    let result = build(&input(vec![m], 4096)).unwrap();
    let context = text(&result["context"]);
    assert!(context.contains("keep EUR") && context.contains("checked totals"));
    assert!(!context.contains("internal-"));
}

#[test]
fn switch_charges_the_delimiter_and_leaves_timestamps_in_the_receipt() {
    let rows = (0..60)
        .map(|i| message(i, &format!("Done: checked {i}.")))
        .collect();
    let result = build(&input(rows, 4096)).unwrap();
    let context = text(&result["context"]);
    assert!(!context.is_empty());
    assert!(context.len() + 2 <= result["budgetTokens"].as_u64().unwrap() as usize);
    assert!(!context.contains("createdAt"));
    assert_eq!(result["through"]["createdAt"], "2026-12-10T01:00:59.000Z");
}

#[test]
fn switch_preserves_the_end_of_a_long_status_report() {
    for details in ["bulk ".repeat(600), "「🟩」\\\"".repeat(500)] {
        let mut report = message(0, &format!(
            "Decision: keep EUR. {details}\n{}Done: migration M12 applied once.\nOpen: keep the archive?\nEnd.",
            (0..20).map(|i| format!("Batch {i}: processed.\n")).collect::<String>()
        ));
        report["changedPaths"] = json!(["src/transfer.rs"]);
        let result = build(&input(vec![report], 2048)).unwrap();
        let context = text(&result["context"]);
        for fact in ["keep EUR", "M12", "src/transfer.rs", "keep the archive?"] {
            assert_eq!(context.matches(fact).count(), 1, "{fact}: {context}");
        }
        assert!(context.len() + 2 <= 512);
        assert!(context.find("keep EUR") < context.find("M12"));
    }
}

#[test]
fn switch_does_not_project_thousands_of_bodies_for_an_unusable_gap() {
    let source = message(0, &"Noise ".repeat(200));
    let delta = vec![&source; 2000];
    let calls = std::cell::Cell::new(0);
    let lines = pack::lines(
        &delta,
        &|row| {
            calls.set(calls.get() + 1);
            privacy::public_row(row, &[], true)
        },
        52,
        true,
        None,
    );
    assert!(lines.iter().all(Option::is_none));
    eprintln!("52 bytes left, {} projections", calls.get());
    assert!(calls.get() < 10, "{} projections", calls.get());
}

#[test]
fn switch_keeps_the_final_question_from_a_single_paragraph() {
    let report = message(
        0,
        &format!(
            "Decision: keep EUR. {}Done: applied M12. Keep the archive?",
            "Processing. ".repeat(600)
        ),
    );
    let result = build(&input(vec![report], 2048)).unwrap();
    let context = text(&result["context"]);
    for fact in ["keep EUR", "applied M12", "Keep the archive?"] {
        assert_eq!(context.matches(fact).count(), 1, "{fact}");
    }
    assert!(context.len() + 2 <= 512);
}

#[test]
fn switch_an_attachment_alone_uses_the_same_private_envelope() {
    let mut m = message(0, "");
    m["role"] = json!("user");
    m["source"] = json!("material");
    m["acceptedMaterial"] = json!({
        "toolCallId":"internal-tool",
        "snapshotDigest":"internal-digest",
        "source":{"tenantId":"internal-tenant","runId":m["runId"],
            "driverId":m["destination"]["driverId"], "harnessId":m["destination"]["harnessId"],
            "connectionId":m["destination"]["connectionId"]},
        "attachments":[
            {"id":"internal-id","fileName":r"C:\internal-path\notes.txt",
             "mimeType":"text/plain","kind":"document","sizeBytes":12},
            {"id":"other","fileName":"report.txt","mimeType":"text/plain","kind":"document","sizeBytes":12}
        ]
    });
    let result = build(&input(vec![m.clone()], 4096)).unwrap();
    let context = text(&result["context"]);
    assert!(
        !context.contains("internal-") && !context.contains("createdAt"),
        "{context}"
    );
    assert!(context.contains("report.txt") && context.contains("Do not repeat"));
    assert_eq!(
        result["selectedMaterials"][0]["attachments"],
        m["acceptedMaterial"]["attachments"]
    );
}

#[test]
fn switch_omits_multiline_credentials_and_private_structured_values() {
    let m = message(
        0,
        r#"Decision: keep EUR.
"runtimeProvenance": {
    "kind": "internal-descriptor",
    "flags": [ "internal-flag" ]
},
API_KEY="internal-start
internal-last"
Authorization: Bearer
  internal-bearer
"knownSecrets": [
  "internal-grant"
]
Done: closed the batch."#,
    );
    let result = build(&input(vec![m], 4096)).unwrap();
    let context = text(&result["context"]);
    assert!(context.contains("keep EUR") && context.contains("closed the batch"));
    assert!(!context.contains("internal-"), "{context}");
}

fn revised_request(sample: usize, lines: usize) -> Value {
    let details = (1..=lines)
        .map(|k| format!("Rândul {k} are aceeași înălțime pentru ambele texte.\n"))
        .collect::<String>();
    let mut old = message(0, "Folosește PORTOCALIU pentru buton.");
    old["role"] = json!("user");
    let mut latest = message(2, &format!("Am recitit specificația finală.\n{details}Rămâne VERDE. Renunț la portocaliu.\nPăstrează spațierea de ieri."));
    latest["role"] = json!("user");
    input(
        vec![
            old,
            message(
                1,
                &format!(
                    "Exemplul precedent.\n```css\n{}\n```\nGata.",
                    "x".repeat(sample)
                ),
            ),
            latest,
            message(3, "Am înțeles."),
        ],
        272_000,
    )
}

#[test]
fn switch_keeps_the_last_edit_verbatim_when_old_code_crosses_the_limit() {
    for size in [6835, 6836, 10_000] {
        let data = revised_request(size, 46);
        let built = build(&data).unwrap();
        let context = text(&built["context"]);
        eprintln!(
            "sample={size} history={} omitted={}",
            context.len(),
            built["omittedMessages"]
        );
        assert!(context.len() + 2 <= 10_000);
        assert!(context.contains("PORTOCALIU"));
        let full = data["messages"][2]["body"].to_string();
        assert_eq!(context.matches(&full).count(), 1, "sample {size}");
        assert!(built["coveredMessageIds"]
            .as_array()
            .unwrap()
            .contains(&json!("id-000002")));
    }
}

#[test]
fn switch_retries_partial_user_text_in_full_without_repeating_the_excerpt() {
    let mut data = revised_request(10_000, 46);
    data["windowTokens"] = json!(4096);
    let first = build(&data).unwrap();
    let id = json!("id-000002");
    assert!(text(&first["context"]).contains("specificația finală"));
    assert!(first["omittedMessageIds"].as_array().unwrap().contains(&id));
    assert!(!first["coveredMessageIds"].as_array().unwrap().contains(&id));
    let mut own = message(4, "continue");
    own["role"] = json!("user");
    own["destination"] = data["destination"].clone();
    own["delivery"] = json!({
        "format":"codevalanche.conversation_handoff_delivery.v2",
        "through":first["through"], "coveredMessageIds":first["coveredMessageIds"],
        "nativeSessionId":session_key("switch-fixture")
    });
    data["messages"].as_array_mut().unwrap().push(own);
    data["nativeSessionId"] = json!("switch-fixture");
    let second = build(&data).unwrap();
    assert!(!text(&second["context"]).contains("specificația finală"));
    assert!(second["omittedMessageIds"]
        .as_array()
        .unwrap()
        .contains(&id));
    data["windowTokens"] = json!(272_000);
    let third = build(&data).unwrap();
    assert!(text(&third["context"]).contains("Rămâne VERDE"));
    assert!(third["coveredMessageIds"].as_array().unwrap().contains(&id));
    assert_eq!(third["omittedMessages"], 0);
}

/// Words added while an agent worked (Steer) belong to the session that took
/// them: every other session gets them once, that one never again.
#[test]
fn an_accepted_steer_crosses_once_and_hides_nothing_its_session_missed() {
    let row = |id: &str, time: u32, driver: &str, session: &str| {
        let mut m = message(time as usize, id);
        m["id"] = json!(id);
        m["role"] = json!("user");
        m["destination"] = json!({"harnessId":driver,"driverId":driver,"connectionId":driver});
        m["nativeSessionId"] = json!(session);
        m
    };
    let mut steer = row("desktop-run-steer:source-run:intent-1", 3, "first", "source-session");
    steer["source"] = json!("steer");
    steer["body"] = json!(" exact \r\nș🙂 ");
    let ask = |messages: Vec<Value>, driver: &str, session: &str| {
        let mut data = input(messages, 65_536);
        data["destination"] = json!({"harnessId":driver,"driverId":driver,"connectionId":driver});
        data["nativeSessionId"] = json!(session);
        build(&data).unwrap()
    };
    // Another agent: once, word for word, even when the journal lists it twice.
    let crossed = ask(vec![steer.clone(), steer.clone()], "second", "destination-session");
    assert_eq!(crossed["coveredMessageIds"], json!([steer["id"]]));
    assert_eq!(crossed["pendingMessages"], 1);
    assert_eq!(text(&crossed["context"]).matches(&steer["body"].to_string()).count(), 1, "{}", crossed["context"]);
    // The session that took it does not hear it again; a new one of the same agent does.
    assert_eq!(ask(vec![steer.clone()], "first", "source-session")["context"], "");
    assert_eq!(ask(vec![steer.clone()], "first", "new-session")["pendingMessages"], 1);
    // Taking a Steer is no proof the session saw what another agent was told before it.
    let foreign = row("FOREIGN_BETWEEN_PROMPT_AND_STEER", 2, "second", "foreign-session");
    let back = ask(vec![row("original-native-prompt", 1, "first", "source-session"), foreign, steer], "first", "source-session");
    let context = text(&back["context"]);
    assert!(context.contains("FOREIGN_BETWEEN_PROMPT_AND_STEER"));
    assert!(!context.contains("exact") && !context.contains("original-native-prompt"));
}
