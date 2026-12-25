use super::*;
use serde_json::json;

#[test]
fn malformed_choice_fields_never_turn_into_free_text() {
    for property in [
        json!({"type":"string","enum":[]}),
        json!({"type":"string","enum":["x".repeat(MAX_ENUM_BYTES + 1)]}),
        json!({"type":"string","anyOf":vec![json!({"const":"x"}); MAX_ENUM_ITEMS + 1]}),
        json!({"type":"string","oneOf":[{"title":"Missing value"}]}),
    ] {
        let card = card_of(json!({"type":"object","properties":{"answer":property}}));
        assert_eq!(card["unsupported"], true);
        assert_eq!(response(&card, "accept", &json!({"answer":"x"})), Err((String::new(), UNSUPPORTED)));
        assert!(response(&card, "decline", &Value::Null).is_ok());
    }
}

#[test]
fn submitted_strings_match_the_editor_for_blank_and_formatted_fields() {
    for (format, good, bad) in [
        ("date", "2024-02-29", "2023-02-29"),
        ("date-time", "2024-02-29T23:59:59-03:30", "2024-03-01T10:15:00+05:60"),
        ("email", "a+b@example.invalid", "a b@example.invalid"),
        ("uri", "urn:fixture:hello", "/relative"),
    ] {
        let card = card_of(json!({"type":"object","required":["answer"],"properties":{
            "answer":{"type":"string","format":format,"default":bad},
            "extra":{"type":"string"}
        }}));
        let submitted = json!({"answer":format!("\u{feff} {good}\t"),"extra":"\u{a0}"});
        assert_eq!(response(&card, "accept", &submitted),
            Ok(json!({"action":"accept","content":{"answer":good}})));
        assert!(card["fields"][0].get("default").is_none());
        for value in ["", " ", "\u{a0}", bad] {
            let result = response(&card, "accept", &json!({"answer":value}));
            assert_eq!(result, Err(("answer".to_owned(), INVALID)));
        }
        assert_eq!(response(&card, "accept", &json!({})), Err(("answer".to_owned(), REQUIRED)));
    }
}

#[test]
fn enum_labels_keep_their_text_through_the_utf16_limit_then_use_the_value() {
    let edge = "\u{1f7e6}".repeat(250);
    assert_eq!(edge.encode_utf16().count(), 500);
    let over = format!("{edge}x");
    let padded = format!(" {} ", "x".repeat(498));
    let padded_over = format!(" {padded}");
    for (label, expected) in [
        (edge.as_str(), edge.as_str()),
        (padded.as_str(), padded.as_str()),
        (over.as_str(), "v"),
        (padded_over.as_str(), "v"),
        (" \t ", "v"),
        ("", "v"),
    ] {
        for property in [
            json!({"type":"string","enum":["v"],"enumNames":[label]}),
            json!({"oneOf":[{"const":"v","title":label}]}),
            json!({"anyOf":[{"const":"v","title":label}]}),
        ] {
            let projected = card_of(json!({
                "type":"object","required":["choice"],"properties":{"choice":property}
            }));
            assert_eq!(projected["fields"][0]["type"], "enum");
            assert_eq!(
                projected["fields"][0]["options"],
                json!([{"value":"v","label":expected}])
            );
            let content = json!({"choice":"v"});
            assert_eq!(
                response(&projected, "accept", &content),
                Ok(json!({"action":"accept","content":content}))
            );
        }
    }
}

fn form(schema: Value) -> Value {
    json!({"threadId":"t","turnId":"u","serverName":"github","mode":"form","message":"Which repository?","requestedSchema":schema})
}
fn schema() -> Value {
    json!({"type":"object","required":["repo","count"],"properties":{
        "repo":{"type":"string","title":"Repository","minLength":1,"maxLength":40},
        "count":{"type":"integer","minimum":1,"maximum":5},
        "private":{"type":"boolean","default":false},
        "visibility":{"type":"string","enum":["pub","priv"],"enumNames":["Public","Private"]},
        "kind":{"oneOf":[{"const":"bug","title":"Bug"},{"const":"feature","title":"Feature"}]}
    }})
}

/// n10 V5: a form or link an MCP server asks for reaches the owner; a tool's
/// approval keeps its own card; anything else is not relayed here.
#[test]
fn n10_v5_forms_and_links_are_relayed_and_tool_approvals_keep_their_card() {
    assert!(relayed(CODEX_MCP_ELICITATION, &form(schema())));
    assert!(relayed(CODEX_MCP_ELICITATION, &json!({"serverName":"auth","mode":"url","message":"Sign in","url":"https://example.com/a"})));
    assert!(relayed(CODEX_MCP_ELICITATION, &json!({"serverName":"old","message":"m","requestedSchema":{"type":"object","properties":{}}})), "no mode is a form");
    let mut tool = form(schema());
    tool["_meta"] = json!({"codex_approval_kind":"mcp_tool_call"});
    assert!(!relayed(CODEX_MCP_ELICITATION, &tool));
    assert!(!relayed("item/tool/requestUserInput", &form(schema())));
    assert!(!relayed(CODEX_MCP_ELICITATION, &json!({"mode":"form","requestedSchema":{}})), "no server");
    assert!(!relayed(CODEX_MCP_ELICITATION, &json!({"serverName":"s","mode":"telepathy"})));
}

#[test]
fn n10_v5_the_card_carries_the_servers_words_and_flat_fields() {
    let card = card(&form(schema()), "codex_elicit_1");
    assert_eq!(card["serverName"], "github");
    assert_eq!(card["message"], "Which repository?");
    assert_eq!(card["mode"], "form");
    assert!(card.get("unsupported").is_none());
    let fields = card["fields"].as_array().unwrap();
    let by = |n: &str| fields.iter().find(|f| f["name"] == n).unwrap().clone();
    assert_eq!(by("repo"), json!({"name":"repo","required":true,"title":"Repository","type":"string","minLength":1,"maxLength":40}));
    assert_eq!(by("count")["type"], "integer");
    assert_eq!(by("private"), json!({"name":"private","required":false,"type":"boolean","default":false}));
    assert_eq!(by("visibility")["options"], json!([{"value":"pub","label":"Public"},{"value":"priv","label":"Private"}]));
    assert_eq!(by("kind")["type"], "enum");
    assert_eq!(by("kind")["options"][1], json!({"value":"feature","label":"Feature"}));
    let nested = card_of(json!({"type":"object","properties":{"deep":{"type":"object"}}}));
    assert_eq!(nested["unsupported"], true);
    assert!(nested["fields"].is_null());
    let link = super::card(&json!({"serverName":"auth","mode":"url","message":"Sign in","url":"https://example.com/a"}), "r");
    assert_eq!(link["url"], "https://example.com/a");
    let unsafe_link = super::card(&json!({"serverName":"auth","mode":"url","message":"m","url":"javascript:alert(1)"}), "r");
    assert_eq!(unsafe_link["unsupported"], true);
    assert!(unsafe_link.get("url").is_none(), "only a web link is shown");
}
fn card_of(schema: Value) -> Value {
    card(&form(schema), "r")
}

#[test]
fn n10_v5_the_owners_answer_goes_back_as_codex_reads_it() {
    let card = card_of(schema());
    assert_eq!(response(&card, "accept", &json!({"repo":"creator","count":2,"private":true,"visibility":"priv","kind":"bug"})).unwrap(),
        json!({"action":"accept","content":{"repo":"creator","count":2,"private":true,"visibility":"priv","kind":"bug"}}));
    assert_eq!(response(&card, "accept", &json!({"repo":"creator","count":1})).unwrap(), json!({"action":"accept","content":{"repo":"creator","count":1}}), "optional fields may stay empty");
    assert_eq!(response(&card, "decline", &Value::Null).unwrap(), json!({"action":"decline","content":null}));
    assert_eq!(response(&card, "cancel", &json!({"repo":"x"})).unwrap(), json!({"action":"cancel","content":null}));
    for (content, field) in [
        (json!({"count":1}), ("repo", "required")),
        (json!({"repo":"","count":1}), ("repo", "invalid")),
        (json!({"repo":"x","count":9}), ("count", "invalid")),
        (json!({"repo":"x","count":1.5}), ("count", "invalid")),
        (json!({"repo":"x","count":1,"visibility":"secret"}), ("visibility", "invalid")),
        (json!({"repo":"x","count":1,"private":"yes"}), ("private", "invalid")),
        (json!({"repo":"x","count":1,"extra":1}), ("extra", "unknown")),
    ] {
        assert_eq!(response(&card, "accept", &content), Err((field.0.to_owned(), field.1)), "{content}");
    }
    assert!(response(&card, "approve", &Value::Null).is_err());
    let link = super::card(&json!({"serverName":"auth","mode":"url","message":"m","url":"https://e.x"}), "r");
    assert_eq!(response(&link, "accept", &Value::Null).unwrap(), json!({"action":"accept","content":null}));
    let nested = card_of(json!({"type":"object","properties":{"deep":{"type":"object"}}}));
    assert!(response(&nested, "accept", &json!({})).is_err(), "a form the card cannot show is never accepted blind");
    assert_eq!(response(&nested, "decline", &Value::Null).unwrap()["action"], "decline");
}

#[test]
fn n10_v5_the_journaled_request_keeps_the_question_family_readable() {
    let params = json!({"serverName":"github","mode":"form","message":"Pick a repo","requestedSchema":{"type":"object","properties":{"repo":{"type":"string"}}}});
    let request = super::request(&params, &json!(7));
    assert_eq!(request["requestId"], "codex_elicitation_7");
    assert_eq!(request["elicitation"]["requestId"], "codex_elicitation_7");
    assert_eq!(request["elicitation"]["serverName"], "github");
    assert!(codevalanche_agent_control::questions::valid_definition(&request["questions"]), "an older build still reads it as a question");
    assert_eq!(request["questions"][0]["prompt"], "Pick a repo");
    let silent = super::request(&json!({"serverName":"auth","mode":"url","url":"https://e.x/a b"}), &json!("x/y"));
    assert_eq!(silent["requestId"], "codex_elicitation_x_y");
    assert_eq!(silent["questions"][0]["prompt"], "auth", "no message: the server's name");
    assert_eq!(silent["elicitation"]["unsupported"], true, "a link with spaces is not opened");
    assert_eq!(super::withdrawn(), json!({"action":"cancel","content":null}));
}

#[test]
fn n10_v5_an_ended_run_reads_as_a_closed_form_in_both_spellings() {
    assert!(super::run_ended("run_terminal"));
    assert!(super::run_ended("run_terminal:run_1_a:run.cancelled"));
    assert!(!super::run_ended("run_terminal_other") && !super::run_ended("run_not_found"));
    let closed = super::closed();
    assert_eq!((closed.status, closed.code.as_str()), (409, "elicitation_closed"));
}
