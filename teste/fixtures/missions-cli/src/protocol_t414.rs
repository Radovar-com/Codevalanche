//! T414's synthetic tool call and exact-once live correction witness.
use super::{Output, Server};
use crate::scenario::Scenario;
use serde_json::{json, Value};

const OWNER_PROMPT: &str = "QA_T414_SEND_CORRECTION";
const CORRECTION: &str = "QA_T414_CORRECTION\nUse  the corrected input.";
const RELEASE: &str = "QA_T414_RELEASE";
const STEERED: &str = "QA_T414_TOOL_STEERED";
const EXECUTED: &str = "QA_T414_WORKER_EXECUTED_ONCE";

pub(super) fn correction_request(
    params: &Value,
    thread: &str,
    turn: &str,
    scenario: &Scenario,
) -> Option<(String, Value)> {
    let [worker] = scenario.workers.as_slice() else {
        return None;
    };
    let text = params["input"]
        .as_array()?
        .iter()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .last()?;
    // The latest owner request follows any carried history. A marker in
    // earlier turns cannot issue a second correction.
    if scenario.scenario_id != "T414" || !text.trim_end().ends_with(OWNER_PROMPT) {
        return None;
    }
    let id = format!("mission-fixture-correction/{turn}");
    let request = json!({
        "id": id, "method": "item/tool/call",
        "params": {
            "threadId": thread, "turnId": turn, "callId": id,
            "tool": "missions_message_agent",
            "arguments": { "agent": worker.title, "message": CORRECTION, "mode": "correction" },
        }
    });
    Some((id, request))
}

pub(super) fn correction_reply(frame: &Value) -> &'static str {
    let result = &frame["result"];
    let answer = result["contentItems"][0]["text"]
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    if result["success"] == true
        && answer.is_some_and(|answer| {
            answer["ok"] == true && answer["delivery"] == "steered into its running turn"
        })
    {
        STEERED
    } else {
        "QA_T414_TOOL_DID_NOT_STEER"
    }
}

impl Server {
    // Called only after the real fixture has verified the thread and turn.
    pub(super) fn t414_steer(&mut self, params: &Value) -> Vec<Output> {
        let Some(parts) = params["input"].as_array() else {
            return vec![];
        };
        let [part] = parts.as_slice() else {
            return vec![];
        };
        if part["type"] != "text" {
            return vec![];
        }
        let Some(turn) = self.active.as_mut() else {
            return vec![];
        };
        match part["text"].as_str() {
            Some(CORRECTION) => {
                turn.t414_corrections = turn.t414_corrections.saturating_add(1);
                vec![]
            }
            // Wait for a separate test-only release so the coordinator gets
            // the tool receipt while this native turn is still active.
            Some(RELEASE) => {
                let answer = if turn.t414_corrections == 1 {
                    EXECUTED
                } else {
                    "QA_T414_WORKER_WRONG_CORRECTION_COUNT"
                };
                self.finish(answer.to_owned())
            }
            _ => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenario::{Mode, Worker};

    fn scenario(mode: Mode) -> Scenario {
        Scenario {
            run_id: "fixture".into(),
            scenario_id: "T414".into(),
            mode,
            rules: vec![],
            workers: vec![Worker {
            isolation: None,
                title: "Fixture worker".into(),
                instructions: "Hold.".into(),
            }],
        }
    }

    fn frame(output: &Output) -> &Value {
        match output {
            Output::Frame(value) => value,
            _ => panic!("expected a protocol frame"),
        }
    }

    fn start(server: &mut Server, scenario: &Scenario, text: &str) -> (String, Vec<Output>) {
        server.handle(&json!({"id":1,"method":"initialize"}), scenario);
        let opened = server.handle(&json!({"id":2,"method":"thread/start"}), scenario);
        let thread = frame(&opened[0])["result"]["thread"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let turn = server.handle(
            &json!({"id":3,"method":"turn/start","params":{
                "threadId":thread,"input":[{"type":"text","text":text}],
            }}),
            scenario,
        );
        (thread, turn)
    }

    #[test]
    fn correction_requires_the_real_tool_receipt_and_is_not_reissued_from_history() {
        let scenario = scenario(Mode::Correction);
        let mut server = Server::new(414);
        let (_, turn) = start(&mut server, &scenario, OWNER_PROMPT);
        assert_eq!(turn.len(), 2);
        let request = frame(&turn[1]);
        assert_eq!(request["method"], "item/tool/call");
        assert_eq!(request["params"]["tool"], "missions_message_agent");
        assert_eq!(
            request["params"]["arguments"],
            json!({
                "agent":"Fixture worker","message":CORRECTION,"mode":"correction",
            })
        );
        assert!(server
            .handle(&json!({"id":"other","result":{"success":true}}), &scenario)
            .is_empty());
        let tool = server.handle(&json!({"id":request["id"],"result":{"success":true,"contentItems":[{
            "type":"inputText","text":json!({"ok":true,"delivery":"steered into its running turn"}).to_string(),
        }]}}), &scenario);
        assert_eq!(frame(&tool[1])["params"]["item"]["text"], STEERED);

        let (_, carried) = start(
            &mut Server::new(415),
            &scenario,
            "QA_T414_SEND_CORRECTION\n\nAnother turn.",
        );
        assert!(carried
            .iter()
            .all(|output| frame(output)["method"] != "item/tool/call"));
    }

    #[test]
    fn live_worker_reports_success_only_for_one_exact_correction() {
        let scenario = scenario(Mode::Silent);
        for (inputs, expected) in [
            (vec![], "QA_T414_WORKER_WRONG_CORRECTION_COUNT"),
            (
                vec!["QA_T414_CORRECTION\nUse the corrected input."],
                "QA_T414_WORKER_WRONG_CORRECTION_COUNT",
            ),
            (vec![CORRECTION], EXECUTED),
            (
                vec![CORRECTION, CORRECTION],
                "QA_T414_WORKER_WRONG_CORRECTION_COUNT",
            ),
        ] {
            let mut server = Server::new(416);
            let (thread, started) = start(&mut server, &scenario, "hold");
            let turn = frame(&started[0])["result"]["turn"]["id"].as_str().unwrap();
            assert_eq!(frame(&started[1])["method"], "turn/started");
            assert_eq!(frame(&started[1])["params"]["turn"]["id"], turn);
            let steer = |id: usize, text: &str| {
                json!({"id":id,"method":"turn/steer","params":{
                    "threadId":thread,"expectedTurnId":turn,"input":[{"type":"text","text":text}],
                }})
            };
            for (index, text) in inputs.iter().enumerate() {
                let reply = server.handle(&steer(4 + index, text), &scenario);
                assert_eq!(reply.len(), 1);
                assert_eq!(frame(&reply[0])["result"]["turnId"], turn);
            }
            let completed = server.handle(&steer(20, RELEASE), &scenario);
            assert_eq!(frame(&completed[2])["params"]["item"]["text"], expected);
            assert_eq!(frame(&completed[3])["params"]["turn"]["id"], turn);
            assert!(
                frame(&server.handle(&steer(21, CORRECTION), &scenario)[0])["error"].is_object()
            );
        }
    }
}
