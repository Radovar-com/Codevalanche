//! A measurement adapter that uses the existing durable custody implementation.
#[path = "../../../../../desktop/src-tauri/src/commands/authorities/agent_turn_custody.rs"]
mod custody;
use custody::{CustodyBinding, CustodyOwner, CustodyStore};
use serde_json::{json, Value};
use std::{io::{self, Read}, path::Path};

fn execute(input: Value) -> Result<Value, String> {
    let text = |key: &str| input.get(key).and_then(Value::as_str).ok_or_else(|| format!("missing_{key}"));
    let store = CustodyStore::open(Path::new(text("profile")?), Path::new(text("workspace")?))?;
    let binding: CustodyBinding = serde_json::from_value(input["binding"].clone()).map_err(|e| e.to_string())?;
    let id = text("turnId")?;
    match text("action")? {
        "prepare" => {
            let owner = CustodyOwner::observe(input["ownerPid"].as_u64().ok_or("owner_pid_missing")? as u32)?;
            Ok(json!({"ok":true,"custody":store.prepare(id,&binding,owner)?}))
        }
        "arm" => {
            let attempt = uuid::Uuid::parse_str(text("attemptId")?).map_err(|e|e.to_string())?;
            let identity = uuid::Uuid::parse_str(text("processIdentity")?).map_err(|e|e.to_string())?;
            let mut lease = store.prepare_attempt(id,&binding,attempt,identity)?;
            lease.arm(input["pid"].as_u64().ok_or("pid_missing")? as u32)?;
            Ok(json!({"ok":true,"custody":lease.reference()}))
        }
        "prove" => {
            let proof = store.prove(id,&binding,|attempt,_| {
                if CustodyOwner::observe(attempt.pid).is_ok() { Err("measurement_child_still_alive".into()) } else { Ok(()) }
            })?;
            let record = store.read(id)?;
            Ok(json!({"ok":true,"proof":proof,"ownerPid":record.owner.pid,"ownerDead":!record.owner.is_current()?}))
        }
        _ => Err("measurement_custody_action_unknown".into()),
    }
}
fn main() {
    let mut buffer = String::new();
    let output = io::stdin().read_to_string(&mut buffer).map_err(|e|e.to_string())
        .and_then(|_|serde_json::from_str(&buffer).map_err(|e|e.to_string())).and_then(execute)
        .unwrap_or_else(|error|json!({"ok":false,"error":error}));
    println!("{output}");
}
