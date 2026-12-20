//! Replays Node's beat archive pass (`scripts/fn7/automation-archive-oracle.mts`)
//! over a real FN-4 conversation store.
use super::*;
use codevalanche_conversations::archive::{Admission, ArchiveSettings, AutomationRun};
use codevalanche_conversations::{Context, Error, Result};
use std::sync::Mutex;

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fn7-automations/automation-archive-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

struct Policy(ArchiveSettings);
impl ArchivePolicy for Policy {
    fn settings(&self, _: &Context) -> Result<ArchiveSettings> {
        Ok(self.0.clone())
    }
    fn automation_runs(&self, _: &Context, manifest: &Value) -> Result<Vec<AutomationRun>> {
        Ok(if manifest["name"] == "Beta" {
            vec![AutomationRun { conversation_id: Some("pending".into()), waiting_review: true, ..AutomationRun::default() }]
        } else {
            Vec::new()
        })
    }
}
struct Evidence {
    unreadable: Option<&'static str>,
}
struct Nothing;
impl Admission for Nothing {
    fn check_current(&self) -> Result<()> {
        Ok(())
    }
}
impl ArchiveEvidence for Evidence {
    fn reserve(&self, _: &Context, _: &str, _: &str) -> Result<Box<dyn Admission>> {
        Ok(Box::new(Nothing))
    }
    fn active_conversation_ids(&self, _: &Context, manifest: &Value) -> Result<Vec<String>> {
        if self.unreadable.is_some_and(|name| manifest["name"] == name) {
            return Err(Error::new(500, "unreadable", "unreadable"));
        }
        Ok(if manifest["name"] == "Beta" { vec!["active".into()] } else { Vec::new() })
    }
    fn queued_conversation_ids(&self, _: &Context, _: &Value, ids: &[String]) -> Result<Vec<String>> {
        Ok(ids.iter().filter(|id| *id == "queued").cloned().collect())
    }
    fn remove_purged_queue(&self, _: &Context, _: &Value, _: &str) -> Result<()> {
        Ok(())
    }
}
#[derive(Default)]
struct Mutation {
    calls: Mutex<Vec<String>>,
}
impl ConversationMutation for Mutation {
    fn reserve(&self, _: &Context, _: &str, cid: &str, actor: &str, refuse: bool) -> Result<Box<dyn Admission>> {
        self.calls.lock().unwrap().push(format!("reserve:{cid}:{actor}:{refuse}"));
        if cid == "refuses" {
            return Err(Error::new(500, "", "Conversation changed since this retention action was planned: it holds queued prompts."));
        }
        Ok(Box::new(Nothing))
    }
    fn retire_retained_and_cancel_wakes(&self, _: &Context, _: &str, cid: &str) -> Result<()> {
        self.calls.lock().unwrap().push(format!("retire:{cid}"));
        Ok(())
    }
}

/// Two registered projects whose ledgers hold the oracle's conversations.
fn fixture(root: &std::path::Path, vectors: &Value) -> (Context, BTreeMap<String, String>) {
    for dir in ["workspaces", "profile", "home", "alpha", "beta"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let projects = ProjectsContext {
        storage_root: root.join("workspaces"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: vectors["nowIso"].as_str().unwrap().into(),
        authorization: None,
    };
    let mut ids = BTreeMap::new();
    for node in vectors["workspaces"].as_array().unwrap() {
        let name = node["name"].as_str().unwrap();
        let manifest = codevalanche_projects::registry::handle(
            &projects,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name": name, "rootDir": root.join(name.to_lowercase()), "fidelityMode": "close"}),
        )
        .unwrap()["workspace"]
            .clone();
        let wid = manifest["id"].as_str().unwrap().to_owned();
        let metadata = codevalanche_projects::registry::metadata_root(&projects, &manifest).unwrap();
        std::fs::create_dir_all(metadata.join(".creator")).unwrap();
        let rows: Vec<Value> = vectors["conversations"][node["id"].as_str().unwrap()]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                let mut row = row.clone();
                let object = row.as_object_mut().unwrap();
                object.remove("projectlessTask");
                if object["automationProvenance"].is_null() {
                    object.remove("automationProvenance");
                } else {
                    // The ledger's own shape (`version: 1`); Node's reader projects it away.
                    object["automationProvenance"]["version"] = json!(1);
                }
                object.insert("workspaceId".into(), json!(wid));
                row
            })
            .collect();
        std::fs::write(
            metadata.join(".creator/conversations.json"),
            serde_json::to_vec(&json!({"workspaceId": wid, "conversations": rows})).unwrap(),
        )
        .unwrap();
        ids.insert(wid, node["id"].as_str().unwrap().to_owned());
    }
    (Context::new(projects), ids)
}

/// Our workspace ids and folders as the oracle's, entries keyed by conversation.
fn node_shaped(mut value: Value, ids: &BTreeMap<String, String>, root: &std::path::Path) -> Value {
    let mut text = value.to_string();
    for (ours, node) in ids {
        text = text.replace(ours, node);
    }
    for name in ["alpha", "beta"] {
        let folder = serde_json::to_string(&root.join(name).to_string_lossy()).unwrap();
        text = text.replace(folder.trim_matches('"'), &format!("/fixture/{name}"));
    }
    value = serde_json::from_str(&text).unwrap();
    for key in ["eligible", "skipped"] {
        if let Some(rows) = value["plan"][key].as_array_mut() {
            rows.sort_by(|a, b| a["conversationId"].as_str().cmp(&b["conversationId"].as_str()));
        }
    }
    for key in ["undo", "failures"] {
        if let Some(rows) = value["summary"][key].as_array_mut() {
            rows.sort_by(|a, b| a["conversationId"].as_str().cmp(&b["conversationId"].as_str()));
        }
    }
    value
}

fn eligible(entry: &Value) -> sweep::Eligible {
    let text = |key: &str| entry[key].as_str().unwrap().to_owned();
    sweep::Eligible {
        workspace_id: text("workspaceId"),
        workspace_name: text("workspaceName"),
        workspace_root_dir: text("workspaceRootDir"),
        conversation_id: text("conversationId"),
        title: serde_json::from_value(entry["title"].clone()).unwrap(),
        projectless: entry["projectless"] == true,
        last_activity_at: text("lastActivityAt"),
        inactive_days: entry["inactiveDays"].as_i64().unwrap(),
        expected_updated_at: text("expectedUpdatedAt"),
    }
}
