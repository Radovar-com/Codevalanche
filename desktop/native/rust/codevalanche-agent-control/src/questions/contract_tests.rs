use super::*;

const NOW: &str = "2000-01-01T00:00:00.000Z";

fn card(count: usize) -> Value {
    let options: Vec<_> = (0..count)
        .map(|n| json!({"id": format!("o{n}"), "label": "A"}))
        .collect();
    json!({
        "requestId": "ask",
        "questions": [{
            "id": "q", "prompt": "Choose", "multiSelect": false,
            "allowOther": true, "options": options
        }]
    })
}

#[test]
fn the_last_option_survives_registration_and_can_be_answered() {
    let request = card(20);
    let normalized = normalize(&request, "tool", "provider", NOW).unwrap();
    assert_eq!(normalized["questions"], request["questions"]);
    assert_eq!(normalized["expiresAt"], "2099-12-07T00:00:00.000Z");
    let questions = &normalized["questions"];
    let select = |id: &str| json!({"q":{"selectedOptionIds":[id]}});
    assert!(valid_answers(questions, &select("o19")));
    assert!(!valid_answers(questions, &select("o20")));
    assert!(valid_definition(&card(0)["questions"]));
    assert_eq!(MAX_OPTIONS, 20);
}

#[test]
fn over_limit_cards_neither_append_nor_reserve_the_request_id() {
    let mut live = LiveQuestions::default();
    let context = QuestionContext {
        tool_call_id: "tool",
        provider_id: "provider",
        now: NOW,
    };
    let mut appended = Vec::new();
    for count in [21, 20] {
        let result = live.register_with_journal(Some("run"), &card(count), &context, false, |v| {
            appended.push(v.clone());
            Ok(())
        });
        if count == 21 {
            assert_eq!(result.unwrap_err(), "ask_user_question_request_invalid");
            assert!(appended.is_empty());
        } else {
            assert_eq!(appended, vec![result.unwrap()]);
        }
    }
}

#[test]
fn each_question_has_its_own_option_limit_and_unique_ids() {
    let mut questions = Vec::new();
    assert!(!valid_definition(&json!([])));
    for i in 0..5 {
        let mut question = card(20)["questions"][0].clone();
        question["id"] = json!(format!("q{i}"));
        questions.push(question);
        assert_eq!(valid_definition(&json!(questions)), i < 4);
    }
    questions.pop();
    questions[3]["options"][19]["id"] = json!("o0");
    assert!(!valid_definition(&json!(questions)));
    questions[3] = questions[0].clone();
    assert!(!valid_definition(&json!(questions)));
}

#[test]
fn ids_use_ascii_bytes_and_text_uses_utf16_code_units() {
    for path in ["/requestId", "/questions/0/id", "/questions/0/options/0/id"] {
        let mut request = card(1);
        for (id, accepted) in [
            ("z".repeat(160), true),
            ("z".repeat(161), false),
            ("é".into(), false),
            (String::new(), false),
        ] {
            *request.pointer_mut(path).unwrap() = json!(id);
            assert_eq!(normalize(&request, "tool", "provider", NOW).is_ok(), accepted, "{path}");
        }
    }
    for (path, units) in [
        ("/0/prompt", 4000),
        ("/0/header", 160),
        ("/0/options/0/label", 500),
        ("/0/options/0/description", 2000),
    ] {
        let mut questions = card(1)["questions"].clone();
        questions[0]["header"] = json!("Header");
        questions[0]["options"][0]["description"] = json!("Description");
        let boundary = "\u{1f642}".repeat(units / 2);
        *questions.pointer_mut(path).unwrap() = json!(boundary);
        assert!(valid_definition(&questions), "{path}");
        *questions.pointer_mut(path).unwrap() = json!(format!("{boundary}a"));
        assert!(!valid_definition(&questions), "{path}");
    }
}

#[test]
fn live_answers_require_known_choices_and_the_permissions_of_each_question() {
    let mut questions = card(2)["questions"].clone();
    let both = json!({"q":{"selectedOptionIds":["o0","o1"]}});
    for invalid in [
        json!({}),
        json!({"q":{"freeText":"\u{feff} "}}),
        json!({"q":{"selectedOptionIds":"o0"}}),
        json!({"q":{"selectedOptionIds":["o0"]},"other":{"freeText":"x"}}),
        both.clone(),
    ] {
        assert!(!valid_answers(&questions, &invalid));
    }
    questions[0]["multiSelect"] = json!(true);
    assert!(valid_answers(&questions, &both));
    let typed = json!({"q":{"freeText":"x"}});
    assert!(valid_answers(&questions, &typed));
    questions[0]["allowOther"] = json!(false);
    assert!(!valid_answers(&questions, &typed));
}

#[test]
fn the_deferred_limit_counts_labels_and_separators_but_excludes_the_prompt() {
    let mut request = card(1);
    let free = format!("{}x", "\u{1f642}".repeat(1998));
    request["answers"] = json!({"q":{"selectedOptionIds":["o0"],"freeText":free}});
    assert_eq!(answer_text(&request, "ask").unwrap(), format!("Choose: A; {free}"));
    request["answers"]["q"]["freeText"] = json!(format!("{free}x"));
    assert_eq!(answer_text(&request, "ask").unwrap_err(), "ask_answer_invalid");
    assert!(valid_answers(&request["questions"], &request["answers"]));
}

/// The card and the answer that comes after its turn read the same identity.
#[test]
fn a_card_and_its_late_answer_accept_the_same_request_id() {
    let questions = json!([{"id":"q","prompt":"Pick","options":[{"id":"a","label":"A"}]}]);
    let admitted = |id: &str| normalize(&json!({"requestId":id,"questions":questions}), "t", "fixture", "2026-01-01T00:00:00.000Z").map(|card| card["requestId"].clone());
    let answered = |id: &str| answer_text(&json!({"requestId":id,"questions":questions,"answers":{"q":{"selectedOptionIds":["a"]}}}), "fixture");
    let longest = format!("Q_9-{}", "x".repeat(MAX_ID_ASCII_BYTES - 4));
    assert_eq!(admitted(&longest).unwrap(), longest);
    assert_eq!(answered(&longest).unwrap(), "Pick: A");
    assert_eq!(answered(&format!(" {longest} ")).unwrap(), "Pick: A");
    assert_eq!(admitted(" q ").unwrap_err(), "ask_user_question_request_invalid");
    for id in ["", &format!("{longest}x"), "q.a", "q a", "é"] {
        assert_eq!(admitted(id).unwrap_err(), "ask_user_question_request_invalid", "{id}");
        assert_eq!(answered(id).unwrap_err(), "fixture_identity_invalid", "{id}");
    }
}

#[test]
fn a_full_card_is_admitted_unchanged_and_all_of_it_can_be_answered() {
    let question = |id: String, options: usize| {
        let mut question = card(options)["questions"][0].clone();
        question["id"] = json!(id);
        question["multiSelect"] = json!(true);
        question
    };
    let questions: Vec<_> = (0..4).map(|n| question(format!("q{n}"), MAX_OPTIONS)).collect();
    let admit = |questions: &[Value]| normalize(&json!({"requestId": "ask", "questions": questions}), "tool", "provider", NOW);
    assert_eq!(admit(&questions).unwrap()["questions"], json!(questions));
    let one_more = [questions.clone(), vec![question("extra".into(), MAX_OPTIONS)]].concat();
    assert_eq!(admit(&one_more).unwrap_err(), "ask_user_question_request_invalid");
    assert_eq!(admit(&[question("extra".into(), MAX_OPTIONS + 1)]).unwrap_err(), "ask_user_question_request_invalid");

    let every: Vec<_> = (0..MAX_OPTIONS).rev().map(|n| format!("o{n}")).collect();
    let answers: serde_json::Map<_, _> =
        (0..4).map(|n| (format!("q{n}"), json!({"selectedOptionIds": every, "freeText": "Other"}))).collect();
    assert!(valid_answers(&json!(questions), &Value::Object(answers)));
}
