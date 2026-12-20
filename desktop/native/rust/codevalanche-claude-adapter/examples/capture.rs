use serde_json::{json, Value};
use std::io::{self, Read};
fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let value: Value = serde_json::from_str(&input).unwrap();
    let behavior = value["permissionBehavior"]
        .as_str()
        .unwrap_or("deny")
        .to_owned();
    let launch = serde_json::from_value(value).unwrap();
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let result = codevalanche_claude_adapter::run_turn(
        launch,
        &cancel,
        |frame| {
            if frame["type"] != "control_request" {
                return None;
            }
            let request = &frame["request"];
            let response = if request["subtype"] == "can_use_tool" {
                match behavior.as_str() {
                    "allow" => json!({"behavior":"allow","updatedInput":request["input"]}),
                    "interrupt" => {
                        json!({"behavior":"deny","message":"Tool permission request aborted","interrupt":true})
                    }
                    _ => {
                        json!({"behavior":"deny","message":"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed."})
                    }
                }
            } else if request["subtype"] == "request_user_dialog" {
                json!({"behavior":"cancelled"})
            } else {
                return Some(
                    json!({"type":"control_response","response":{"subtype":"error","request_id":frame["request_id"],"error":format!("Codevalanche does not answer the control request {}.",request["subtype"].as_str().unwrap_or("undefined"))}}),
                );
            };
            Some(
                json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":response}}),
            )
        },
        |_| {},
    );
    match result {
        Ok(output) => println!("{}", serde_json::to_string(&output).unwrap()),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1)
        }
    }
}
