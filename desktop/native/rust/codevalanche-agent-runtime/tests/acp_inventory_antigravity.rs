//! The installed app reads its configured connections natively. Until the ACP store
//! fed that inventory, a ready Antigravity (or Grok, Kimi) connection was saved on
//! disk but never reached Settings or the chat agent list (1.1.72.6).
use codevalanche_agent_runtime::acp_connections::{inventory::ConfiguredAcpSource, store};
use codevalanche_ai_connections::{configured::ojson::J, feed::AcpSource};
use serde_json::{json, Value};

/// The row the desktop wrote for the real signed-in agy (path made neutral).
fn row() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/antigravity/auto-connection-row.json")).unwrap()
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

/// 23 Nov 2026 (Google's consumer terms): while the switch is on, the picker
/// gets only Antigravity's Gemini models; Claude and GPT through agy stay out.
#[test]
fn antigravity_lists_only_its_gemini_models_under_the_consumer_terms_switch() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join(store::FILE), json!({"schemaVersion": 1, "entries": [row()]}).to_string()).unwrap();
    let entry = value(&ConfiguredAcpSource.read(temp.path()).rows[0].entry);
    let ids: Vec<String> = entry["modelReferences"].as_array().unwrap().iter().map(|r| r["modelId"].as_str().unwrap().to_owned()).collect();
    assert!(ids.iter().any(|id| id.starts_with("acp:gemini-")), "{ids:?}");
    let other = ids.iter().any(|id| id.starts_with("acp:claude") || id.starts_with("acp:gpt"));
    assert_eq!(other, !codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_CONSUMER_TOS_STRICT, "{ids:?}");
}
