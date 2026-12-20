//! JSON replay bridge for cross-language tests. No subprocess or provider access.
use codevalanche_acp_client::*;
use serde_json::{json, Value};
use std::io::{self, Read};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let commands: Vec<Value> = serde_json::from_str(&input)?;
    let mut client = AcpClient::new();
    let mut output = Vec::new();
    for command in commands {
        let result = match command["op"].as_str().unwrap_or("") {
            "validate" => json!({"accepted":match command["kind"].as_str().unwrap_or("") {
                "envelope"=>validate_envelope(&command["value"]),
                "result"=>validate_result(command["method"].as_str().unwrap_or(""),&command["value"]),
                "update"=>validate_update(&command["value"]),
                "permission"=>validate_permission(&command["value"]),
                "permission_option"=>validate_permission_option(&command["value"]),
                _=>false,
            }}),
            "request" => match client.request(
                command["method"].as_str().unwrap_or(""),
                command["params"].clone(),
            ) {
                Ok(frame) => json!({"frame":frame}),
                Err(error) => json!({"error":error}),
            },
            "feed" => {
                let bytes: Vec<u8> = serde_json::from_value(command["bytes"].clone())?;
                match client.feed(&bytes) {
                    Ok(events) => json!({"events":events}),
                    Err(error) => json!({"error":error}),
                }
            }
            "permission" => {
                let decision: PermissionDecision =
                    serde_json::from_value(command["decision"].clone())?;
                match build_permission_response(&command["id"], &command["params"], decision) {
                    Ok(frame) => json!({"frame":frame}),
                    Err(error) => json!({"error":error}),
                }
            }
            "finish" => match client.finish() {
                Ok(events) => json!({"events":events}),
                Err(error) => json!({"error":error}),
            },
            _ => return Err("unknown ACP replay operation".into()),
        };
        output.push(result);
    }
    println!("{}", serde_json::to_string(&output)?);
    Ok(())
}
