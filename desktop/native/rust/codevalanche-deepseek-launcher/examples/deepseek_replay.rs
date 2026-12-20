use codevalanche_deepseek_launcher::{
    model_tag, permission_mode, safe_child_environment, DeepseekProtocol,
};
use serde_json::{json, Value};
use std::io::{self, BufRead};
fn replay(input: &Value) -> Result<Value, String> {
    match input["op"].as_str().unwrap_or("protocol") {
        "env" => safe_child_environment(
            &input["source"],
            &input["overlay"],
            input["windows"].as_bool().unwrap_or(cfg!(windows)),
            &input["custody"],
        ),
        "model" => Ok(json!(model_tag(input["selected"].as_str()))),
        "mode" => Ok(json!({"dshPermissionMode":permission_mode(input["mode"].as_str())})),
        _ => {
            let mut protocol = DeepseekProtocol::new(input["runId"].as_str());
            let mut wire = Vec::new();
            let mut events = Vec::new();
            let mut pending = Vec::new();
            for action in input["actions"].as_array().ok_or("actions required")? {
                if let Some(request) = action.get("request") {
                    wire.push(
                        protocol
                            .request(
                                request["method"].as_str().ok_or("method required")?,
                                request["params"].clone(),
                            )
                            .map_err(|e| e.to_string())?,
                    );
                } else if action.get("chunk").is_some() || action.get("chunkBytes").is_some() {
                    let bytes: Vec<u8> = if let Some(text) = action["chunk"].as_str() {
                        text.as_bytes().to_vec()
                    } else {
                        action["chunkBytes"]
                            .as_array()
                            .ok_or("chunk bytes required")?
                            .iter()
                            .map(|value| {
                                value
                                    .as_u64()
                                    .and_then(|v| u8::try_from(v).ok())
                                    .ok_or("invalid byte")
                            })
                            .collect::<Result<_, _>>()?
                    };
                    let accepted = protocol.feed(&bytes).map_err(|e| e.to_string())?;
                    for event in &accepted {
                        if event["kind"] == "permission" {
                            pending.push(event["id"].clone());
                        }
                    }
                    events.extend(accepted);
                } else if let Some(decision) = action["decision"].as_str() {
                    let id = if let Some(id) = action.get("id") {
                        id.clone()
                    } else {
                        if pending.is_empty() {
                            return Err("no permission pending".into());
                        }
                        pending.remove(0)
                    };
                    wire.push(protocol.decide(&id, decision)?);
                } else if let Some(reason) = action["fail"].as_str() {
                    events.extend(protocol.fail(reason));
                }
            }
            Ok(
                json!({"wire":wire,"events":events,"assistantText":protocol.assistant_text(),"permissionCount":protocol.permission_count()}),
            )
        }
    }
}
fn main() {
    for line in io::stdin().lock().lines() {
        let output = line
            .map_err(|e| e.to_string())
            .and_then(|line| serde_json::from_str::<Value>(&line).map_err(|e| e.to_string()))
            .and_then(|input| replay(&input));
        println!(
            "{}",
            match output {
                Ok(value) => value,
                Err(error) => json!({"error":error}),
            }
        );
    }
}
