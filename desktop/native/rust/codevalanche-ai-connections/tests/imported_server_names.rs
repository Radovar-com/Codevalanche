//! A server imported from Claude Code or Codex stays in the list whatever its
//! owner called it: the name is free text, the list's id is not.
#![cfg(feature = "connections")]
use codevalanche_ai_connections::{
    domain::AiConnections, Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::sync::Arc;
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

struct Offline;
impl SecretCustody for Offline {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("offline".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("offline".into()) }
}
struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> { Err(TransportError::Upstream) }
}

/// What the import counted, the (id, name) rows the list shows after it, and the whole list.
/// The import runs twice: the second pass has to find the same rows again.
fn import(names: &[&str]) -> (Value, Vec<(String, String)>, Value) {
    let root = tempfile::tempdir().unwrap();
    let home = app_folder(root.path());
    let servers: serde_json::Map<String, Value> =
        names.iter().map(|name| (name.to_string(), json!({"command":"node","args":["server.js"]}))).collect();
    let codex: String = names.iter().map(|name| format!("[mcp_servers.{}]\ncommand = \"node\"\n", json!(name))).collect();
    std::fs::write(home.join(".claude.json"), json!({"mcpServers":servers,"projects":{"/work/shop":{"mcpServers":servers}}}).to_string()).unwrap();
    std::fs::create_dir_all(home.join(".codex")).unwrap();
    std::fs::write(home.join(".codex/config.toml"), codex).unwrap();
    let env = [("USERPROFILE", &home), ("HOME", &home)].map(|(key, path)| (key.to_string(), path.to_string_lossy().into_owned())).into();
    let ctx = Context::new(home.join("profile"), env, 1_700_000_000_000, Arc::new(NoNetwork), Arc::new(Offline)).unwrap();
    let connections = AiConnections::new(&ctx);
    let ask = |method: &str, body: Value| -> Value {
        let request = Request {
            method: method.into(), path: "/api/codevalanche-desktop/plugins".into(),
            query: Default::default(), headers: Default::default(), body,
        };
        let response = connections.handle(&ctx, &request).unwrap();
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(response.status, 200, "{body}");
        body
    };
    let first = ask("POST", json!({"action":"import","source":"all"}))["imported"].clone();
    let again = ask("POST", json!({"action":"import","source":"all"}))["imported"].clone();
    for source in ["claude-code", "codex"] {
        assert_eq!(again[source]["updated"], first[source]["added"], "{source}: the second import finds the rows of the first");
    }
    let list = ask("GET", Value::Null);
    let rows = list["registry"]["entries"].as_array().unwrap().iter()
        .filter(|row| ["claude-code", "codex"].contains(&row["origin"].as_str().unwrap()))
        .map(|row| (row["id"].as_str().unwrap().to_owned(), row["name"].as_str().unwrap().to_owned()))
        .collect();
    (first, rows, list)
}

#[test]
fn a_server_with_any_name_stays_in_the_list_after_the_import() {
    let names = ["Bază de date", "Docs (staging)", "c++"];
    let (counted, rows, _) = import(&names);
    assert_eq!((&counted["claude-code"]["added"], &counted["codex"]["added"]), (&json!(6), &json!(3)));
    for name in names {
        assert_eq!(rows.iter().filter(|row| row.1 == name).count(), 3, "{name}: own, in the project, and Codex: {rows:?}");
    }
}

#[test]
fn a_plain_name_keeps_the_id_it_always_had() {
    let (_, rows, _) = import(&["docs-server"]);
    let ids: Vec<_> = rows.iter().map(|row| row.0.as_str()).collect();
    assert!(ids.contains(&"mcp:claude-code:docs-server") && ids.contains(&"mcp:codex:docs-server"), "{ids:?}");
    assert!(ids.iter().any(|id| id.starts_with("mcp:claude-code:project:") && id.ends_with(":docs-server")), "{ids:?}");
}

/// The answer goes to `scripts/contracts/check-old-data.mjs`, which hands it to the real Studio reader.
#[test]
fn old_server_names_export() {
    let shapes: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/old-data/profile.json")).unwrap();
    let names: Vec<&str> = shapes["servers"].as_array().unwrap().iter().map(|name| name.as_str().unwrap()).collect();
    let (_, rows, list) = import(&names);
    for name in &names {
        assert!(rows.iter().any(|row| row.1 == name.trim()), "{name}: {rows:?}");
    }
    println!("\nCV_OLD_DATA {}", json!({ "case": "imported servers", "read": "plugins", "names": names, "body": list }));
}
