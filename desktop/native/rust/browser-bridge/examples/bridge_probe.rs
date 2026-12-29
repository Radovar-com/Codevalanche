//! Test-only NDJSON adapter. Register this executable as the host in an
//! isolated browser fixture. It has its own IPC endpoint, separate from Studio.
use codevalanche_browser_bridge::{try_host, ExtensionBroker};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead},
    time::Duration,
};

fn main() -> Result<(), String> {
    if let Some(status) = try_host() {
        std::process::exit(status)
    }
    let bridge =
        ExtensionBroker::start(|profile, event| println!("{}", json!({"profile":profile,"event":event})))?;
    println!("{}", json!({"ready":true}));
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let command: Value = serde_json::from_str(&line).map_err(|_| "invalid_json")?;
        if command["op"] == "profiles" {
            println!("{}", json!({"profiles":bridge.profiles()}));
            continue;
        }
        let bridge = bridge.clone();
        std::thread::spawn(move || {
            let profile = command["profile"].as_str().unwrap_or_default();
            let envelope = command["envelope"].clone();
            let id = envelope["id"].clone();
            let limit = Duration::from_millis(command["timeoutMs"].as_u64().unwrap_or(120000));
            let out = match command["op"].as_str() {
                Some("send") => bridge
                    .send(profile, envelope)
                    .map(|_| json!({"id":id,"sent":true})),
                Some("request") => bridge
                    .request(profile, envelope, limit, &|| false)
                    .map(|response| json!({"id":id,"response":response})),
                _ => Err("invalid_op".to_owned()),
            };
            println!(
                "{}",
                out.unwrap_or_else(|error| json!({"id":id,"error":error}))
            );
        });
    }
    Ok(())
}
