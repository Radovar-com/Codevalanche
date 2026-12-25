use super::{permission_response, question_card, question_response};
use serde_json::json;

#[test]
fn native_replies_match_the_recorded_permission_and_question_events() {
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/fixtures/fn3-agent-runtime/zcode-node.json");
    let oracle: serde_json::Value = serde_json::from_slice(&std::fs::read(fixture).unwrap()).unwrap();
    let mut checked = 0;
    for run in oracle["runs"].as_array().unwrap() {
        let name = run["name"].as_str().unwrap();
        if !name.starts_with("permission_") && name != "question_answered" {
            continue;
        }
        let requests = run["script"]["steps"].as_array().unwrap().iter().filter_map(|s| s.get("request"));
        let decisions = run["decisions"].as_array().unwrap();
        for (index, request) in requests.enumerate() {
            let params = &request["params"];
            let decision = if decisions.len() == 1 { &decisions[0] } else { &decisions[index] };
            let answer = match request["method"].as_str().unwrap() {
                "interaction/requestPermission" => {
                    let options = params["options"].as_array().map(Vec::as_slice).unwrap_or_default();
                    permission_response(options, super::allow_always_rules(options).is_some(), decision["decision"].as_str().unwrap())
                }
                "interaction/requestUserInput" => {
                    let card = question_card(params).unwrap();
                    question_response(params, &card["questions"], &decision["answers"])
                }
                _ => panic!("{name}"),
            };
            assert_eq!(json!({"id":request["id"], "result":answer}), run["responses"][index], "{name}");
            checked += 1;
        }
    }
    assert_eq!(checked, 12);
}

#[test]
fn question_answers_use_the_offered_label_and_original_key() {
    let params = json!({"requestId":format!("x/{}", "a".repeat(160)),
        "questions":[{"question":"Choose", "options":[{"value":"first"},{"label":"second"}]}]});
    let card = question_card(&params).unwrap();
    assert_eq!(card["requestId"], format!("zcode_x_{}", "a".repeat(148)));
    let answers = json!({"question_1":{"selectedOptionIds":["unknown","option_2"],"freeText":" extra "}});
    assert_eq!(question_response(&params, &card["questions"], &answers),
        json!({"action":"accept","content":{"answers":{"Choose":["second","extra"]}}}));
}

#[test]
fn a_question_without_words_carries_a_code_instead_of_an_english_sentence() {
    let params = json!({"requestId":"q1","questions":[{"options":[{"label":"Yes"},{"label":"No"}]}]});
    let card = question_card(&params).unwrap();
    let question = &card["questions"][0];
    assert_eq!((question["prompt"].as_str(), question["promptCode"].as_str()), (Some(""), Some("unworded")));
    assert!(codevalanche_agent_control::questions::valid_definition(&card["questions"]), "the card is still a valid question");
    let worded = question_card(&json!({"requestId":"q2","questions":[{"question":"Pick","options":[{"label":"Yes"}]}]})).unwrap();
    assert_eq!(worded["questions"][0]["prompt"], "Pick");
    assert!(worded["questions"][0].get("promptCode").is_none());
}
