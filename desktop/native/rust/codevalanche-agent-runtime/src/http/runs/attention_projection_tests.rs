//! Combine the request owner's policy with the actual Missions read limits.
//! Missions is an existing development dependency of this crate.
use super::{RunAction, APPROVE, QUESTION};
use codevalanche_missions::views::{attention_limits as limits, request_card};
use serde_json::{json, Value};

pub(super) fn declared(route: &RunAction) -> Value {
    let mut op = Value::from((route.declare)());
    let entries: &[(&str, usize, &str)] = if route.key() == APPROVE.key() {
        &[
            ("attentionLabel", limits::ITEM_LABEL_SCALARS, "unicodeScalars"),
            ("attentionCommand", limits::COMMAND_SCALARS, "unicodeScalars"),
            ("attentionCwd", limits::CWD_SCALARS, "unicodeScalars"),
            ("attentionBenignCommandBytes", limits::BENIGN_COMMAND_BYTES, "bytes"),
        ]
    } else if route.key() == QUESTION.key() {
        &[
            ("attentionQuestions", limits::QUESTIONS, "items"),
            ("attentionPrompt", limits::PROMPT_SCALARS, "unicodeScalars"),
            ("attentionHeader", limits::HEADER_SCALARS, "unicodeScalars"),
            ("attentionOptionLabel", limits::OPTION_LABEL_SCALARS, "unicodeScalars"),
            ("attentionOptionDescription", limits::OPTION_DESCRIPTION_SCALARS, "unicodeScalars"),
            ("attentionServerName", limits::SERVER_NAME_SCALARS, "unicodeScalars"),
        ]
    } else {
        return op;
    };
    let target = op["policy"]["limits"].as_object_mut().expect(route.id);
    assert!(!target.is_empty(), "{}: missing request limits", route.id);
    for &(name, value, unit) in entries {
        let old = target.insert(name.to_owned(), json!({"value":value, "unit":unit}));
        assert!(old.is_none(), "{}: duplicate limit {name}", route.id);
    }
    op
}

fn read_card(event: Value) -> Option<Value> {
    let state = if event["kind"] == "approval.requested" {
        json!({"runId":"r","pendingApprovalIds":["a"]})
    } else {
        json!({"runId":"r","pendingUserQuestion":{"status":"waiting","requestId":"q"}})
    };
    request_card(&[event], &state, "/work", &|s| s.to_owned()).map(|(_, card)| card)
}

fn question() -> Value {
    json!({"seq":1,"kind":"user_question.requested","payload":{
        "requestId":"q","elicitation":{"serverName":"server","mode":"form"},
        "questions":[{"id":"one","prompt":"prompt","header":"header",
            "options":[{"id":"item","label":"option","description":"description"}]}]
    }})
}

#[test]
fn attention_card_text_uses_the_exported_scalar_limits() {
    let approval = json!({"seq":1,"kind":"approval.requested","payload":{
        "approvalId":"a","scope":"terminal.exec","nativeRequest":{
            "harnessId":"codex","method":"item/commandExecution/requestApproval",
            "commandPreview":"preview","cwd":"/work"
        }
    }});
    let prompt = question();
    let approve = declared(&APPROVE);
    let answer = declared(&QUESTION);
    let approval_limits = &approve["policy"]["limits"];
    let question_limits = &answer["policy"]["limits"];
    for (event, bounds, key, source, output) in [
        (&approval, approval_limits, "attentionCommand", "/nativeRequest/commandPreview", "/command"),
        (&approval, approval_limits, "attentionCwd", "/nativeRequest/cwd", "/cwd"),
        (&prompt, question_limits, "attentionPrompt", "/questions/0/prompt", "/questions/0/prompt"),
        (&prompt, question_limits, "attentionHeader", "/questions/0/header", "/questions/0/header"),
        (&prompt, question_limits, "attentionOptionLabel", "/questions/0/options/0/label", "/questions/0/options/0/label"),
        (&prompt, question_limits, "attentionOptionDescription", "/questions/0/options/0/description", "/questions/0/options/0/description"),
        (&prompt, question_limits, "attentionServerName", "/elicitation/serverName", "/serverName"),
    ] {
        assert_eq!(bounds[key]["unit"], "unicodeScalars", "{key}");
        let count = bounds[key]["value"].as_u64().unwrap() as usize;
        let expected = "🟦".repeat(count);
        for extra in ["", "x"] {
            let mut changed = event.clone();
            *changed["payload"].pointer_mut(source).unwrap() = json!(format!("{expected}{extra}"));
            let card = read_card(changed).expect(key);
            assert_eq!(card.pointer(output).unwrap().as_str(), Some(expected.as_str()), "{key}");
            assert_eq!(card["complete"], extra.is_empty(), "{key}");
        }
    }
}

#[test]
fn projection_count_is_separate_from_request_admission_and_option_count() {
    let policy = declared(&QUESTION);
    let bounds = &policy["policy"]["limits"];
    assert_eq!(bounds["attentionQuestions"]["unit"], "items");
    assert_eq!(bounds["questionOptions"]["unit"], "items");
    let maximum = bounds["attentionQuestions"]["value"].as_u64().unwrap() as usize;
    let options = bounds["questionOptions"]["value"].as_u64().unwrap() as usize;
    let mut event = question();
    let mut item = event["payload"]["questions"][0].clone();
    item["options"] = Value::Array((0..options)
        .map(|n| json!({"id":n.to_string(),"label":"choice"}))
        .collect());
    for n in [0, maximum, maximum + 1] {
        let mut rows = Vec::new();
        for index in 0..n {
            item["id"] = json!(index.to_string());
            rows.push(item.clone());
        }
        event["payload"]["questions"] = Value::Array(rows);
        let card = read_card(event.clone());
        if n == maximum {
            let shown = card.expect("complete set");
            let questions = shown["questions"].as_array().unwrap();
            assert_eq!(questions.len(), maximum);
            assert!(questions.iter().all(|q| q["options"].as_array().unwrap().len() == options));
        } else {
            assert!(card.is_none());
        }
    }
}
