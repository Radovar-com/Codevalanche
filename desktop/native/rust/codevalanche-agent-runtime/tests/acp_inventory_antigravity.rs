//! The installed app reads its configured connections natively. Until the ACP store
//! fed that inventory, a ready Antigravity (or Grok, Kimi) connection was saved on
//! disk but never reached Settings or the chat agent list (1.1.72.6).
use codevalanche_agent_runtime::acp_connections::{inventory::ConfiguredAcpSource, store};
use codevalanche_ai_connections::{configured::ojson::J, feed::AcpSource};
use serde_json::{json, Value};

/// The row the desktop wrote for the real signed-in agy (path made neutral).
fn row() -> Value {
    let mut row: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/antigravity/auto-connection-row.json")).unwrap();
    if !cfg!(windows) {
        // The fixture's command is a Windows path, not absolute anywhere else.
        for owner in ["launch", "installation"] {
            row[owner]["command"] = json!("/home/person/.local/bin/agy");
        }
    }
    row
}

fn value(j: &J) -> Value {
    match j {
        J::Null => Value::Null,
        J::Bool(b) => json!(b),
        J::Num(n) => if n.fract() == 0.0 { json!(*n as i64) } else { json!(n) },
        J::Str(s) => json!(s),
        J::Arr(items) => Value::Array(items.iter().map(value).collect()),
        J::Obj(fields) => Value::Object(fields.iter().map(|(k, v)| (k.clone(), value(v))).collect()),
    }
}

#[test]
fn a_saved_antigravity_connection_is_in_the_native_inventory_ready_to_chat() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join(store::FILE), json!({"schemaVersion": 1, "entries": [row()]}).to_string()).unwrap();
    let agents = ConfiguredAcpSource.read(temp.path());
    assert_eq!(agents.state, "current");
    assert_eq!(agents.rows.len(), 1);
    let entry = value(&agents.rows[0].entry);
    assert_eq!(entry["externalAgent"]["agentId"], "dedicated:antigravity");
    assert_eq!(entry["method"], "official_login");
    assert_eq!(entry["label"], "Antigravity");
    assert_eq!(entry["modelSelection"]["availability"], "available");
    assert_eq!(entry["modelSelection"]["choice"]["connectionId"], row()["connectionId"]);
    assert!(!entry["modelReferences"].as_array().unwrap().is_empty(), "the account's models are listed");
    // The same entry the inventory contract accepts (`feed::contract` antigravity_tests).
    if let Some(path) = std::env::var_os("CODEVALANCHE_WRITE_ANTIGRAVITY_ENTRY") {
        std::fs::write(path, serde_json::to_string_pretty(&entry).unwrap()).unwrap();
    }
}

/// 26 Dec 2026: the picker gets every model `agy` offers the account, its
/// Claude and GPT ones included, not only Gemini.
#[test]
fn antigravity_lists_every_model_agy_offers_the_account() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join(store::FILE), json!({"schemaVersion": 1, "entries": [row()]}).to_string()).unwrap();
    let entry = value(&ConfiguredAcpSource.read(temp.path()).rows[0].entry);
    let listed: Vec<String> = entry["modelReferences"].as_array().unwrap().iter().map(|r| r["modelId"].as_str().unwrap().to_owned()).collect();
    let offered: Vec<String> = row()["probe"]["configOptions"][0]["options"].as_array().unwrap().iter()
        .map(|m| format!("acp:{}", m["value"].as_str().unwrap())).collect();
    assert!(offered.iter().any(|id| id.starts_with("acp:claude-")), "{offered:?}");
    assert_eq!(listed, offered);
}

/// 26 Dec 2026: Antigravity had no reasoning levels to choose from. Each model
/// gets the ones `agy` lists for it, under `agy`'s names, already on a
/// connection saved before.
#[test]
fn each_antigravity_model_has_the_levels_agy_lists_for_it() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join(store::FILE), json!({"schemaVersion": 1, "entries": [row()]}).to_string()).unwrap();
    let entry = value(&ConfiguredAcpSource.read(temp.path()).rows[0].entry);
    let of = |model: &str| entry["modelReferences"].as_array().unwrap().iter().find(|r| r["modelId"] == format!("acp:{model}")).unwrap().clone();
    let three = json!([{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High"}]);
    let mut four = three.clone();
    four.as_array_mut().unwrap().push(json!({"id":"xhigh","label":"Extra"}));
    assert_eq!(of("gemini-4-neon")["reasoningEfforts"], four);
    assert_eq!(of("gemini-4-neon")["defaultReasoningEffort"], "high");
    assert_eq!(of("claude-opus-5-5")["reasoningEfforts"], three);
    assert!(of("claude-opus-5-5").get("defaultReasoningEffort").is_none(), "agy did not say it");
    for fixed in ["gpt-oss-120b-medium", "gemini-pro-orchestrator-neon"] {
        assert!(of(fixed).get("reasoningEfforts").is_none(), "{fixed}");
    }
}
