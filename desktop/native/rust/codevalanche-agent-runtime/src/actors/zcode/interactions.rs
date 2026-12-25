//! ZCode's native permission offers and AskUserQuestion payloads.
use super::text;
use serde_json::{json, Map, Value};

/// `promptCode` of a question ZCode asked without words (read by Studio's question card).
pub(crate) const UNWORDED: &str = codevalanche_agent_control::questions::UNWORDED;

pub(super) enum Kind {
    Permission { options: Vec<Value>, allow_always: bool },
    Plan,
    Question,
}
/// One card per ZCode requestId, however many protocol ids announce it.
pub(super) struct Interaction {
    pub(super) kind: Kind,
    /// Only this id can receive a new answer. The first id still identifies
    /// the displayed card in Live::by_event.
    pub(super) latest_id: Value,
    pub(super) response: Option<Value>,
    /// ZCode settled the question itself (`userInput.resolved`): its card is gone.
    pub(super) withdrawn: bool,
}

impl Interaction {
    pub(super) fn reannounce(&mut self, id: &Value) -> Option<Value> {
        self.latest_id = id.clone();
        self.response.clone()
    }
}

/// `approvalScopeForTool`.
pub(super) fn approval_scope(tool: &str) -> &'static str {
    match tool.to_lowercase().as_str() {
        "write" | "edit" | "multiedit" | "notebookedit" | "applypatch" => "fs.write",
        "webfetch" | "websearch" => "network",
        _ => "terminal.exec",
    }
}

/// `readZCodeAllowAlwaysOffer`: the rules of ZCode's own "always allow" answer.
pub(super) fn allow_always_rules(options: &[Value]) -> Option<Vec<String>> {
    let option = options.iter().find(|o| o["kind"] == "allow_always")?;
    Some(
        option["response"]["permissionUpdates"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|update| update["rules"].as_array().into_iter().flatten())
            .filter_map(|rule| text(&rule["toolName"]).map(str::to_owned))
            .collect(),
    )
}

/// The answer to an `interaction/requestPermission` (the person's decision is `{"decision": ...}`).
pub(super) fn permission_response(options: &[Value], allow_always: bool, decision: &str) -> Value {
    let wanted = match decision {
        "deny" => "deny",
        "allow_session" if allow_always => "allow_always",
        _ => "allow_once",
    };
    match options.iter().find(|o| o["kind"] == wanted) {
        Some(option) => option["response"].clone(),
        None => json!({"decision": if decision == "deny" { "deny" } else { "allow" }}),
    }
}

/// What the person's answers are to ZCode, by question text.
pub fn question_response(params: &Value, questions: &Value, answers: &Value) -> Value {
    let mut reply = Map::new();
    let rows = params["questions"].as_array().map(Vec::as_slice).unwrap_or_default();
    for (index, question) in questions.as_array().into_iter().flatten().enumerate() {
        let Some(key) = rows.get(index).and_then(|row| text(&row["question"])) else { continue };
        let answer = &answers[question["id"].as_str().unwrap_or_default()];
        if answer.is_null() || answer == &json!(false) {
            continue;
        }
        let mut labels: Vec<Value> = answer["selectedOptionIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|id| question["options"].as_array()?.iter().find(|o| o["id"] == *id).map(|o| o["label"].clone()))
            .filter(|label| !label.is_null())
            .collect();
        if let Some(own) = answer["freeText"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            labels.push(json!(own));
        }
        reply.insert(key.to_owned(), Value::Array(labels));
    }
    json!({"action": "accept", "content": {"answers": reply}})
}

/// `mapUserQuestions`: ZCode's AskUserQuestion as the question card.
pub fn question_card(params: &Value) -> Option<Value> {
    let request_id = text(&params["requestId"])?;
    let id: String = request_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .take(150)
        .collect();
    let rows = params["questions"].as_array().map(Vec::as_slice).unwrap_or_default();
    let questions: Vec<Value> = rows
        .iter()
        .enumerate()
        .map(|(index, question)| {
            let options: Vec<Value> = question["options"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(option_index, option)| {
                    let mut out = json!({
                        "id": format!("option_{}", option_index + 1),
                        "label": text(&option["label"]).or_else(|| text(&option["value"])).map(str::to_owned).unwrap_or_else(|| format!("Option {}", option_index + 1)),
                    });
                    if let Some(description) = text(&option["description"]) {
                        out["description"] = json!(description);
                    }
                    out
                })
                .collect();
            let mut out = json!({"id": format!("question_{}", index + 1)});
            if let Some(header) = text(&question["header"]) {
                out["header"] = json!(header);
            }
            match text(&question["question"]).or_else(|| text(&question["prompt"])) {
                Some(words) => out["prompt"] = json!(words),
                // No words to show: the card says so in the person's language.
                None => {
                    out["prompt"] = json!("");
                    out["promptCode"] = json!(UNWORDED);
                }
            }
            out["multiSelect"] = json!(question["multiSelect"] == true);
            out["allowOther"] = json!(true);
            out["options"] = json!(options);
            out
        })
        .collect();
    Some(json!({"requestId": format!("zcode_{id}"), "questions": questions}))
}

#[test]
fn reannouncements_replace_the_destination_and_replay_only_settled_answers() {
    let mut card = Interaction {
        kind: Kind::Question, latest_id: json!("first"), response: None, withdrawn: false,
    };
    assert_eq!(card.reannounce(&json!(2)), None);
    assert_eq!(card.latest_id, json!(2));
    card.response = Some(json!({"action":"decline"}));
    assert_eq!(card.reannounce(&json!("again")), Some(json!({"action":"decline"})));
    assert_eq!(card.latest_id, json!("again"));
}
