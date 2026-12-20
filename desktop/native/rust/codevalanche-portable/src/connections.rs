//! Only public account-independent metadata. No native secret store, vendor
//! home, executable, launch environment, probe, receipt or cached authentication.
use crate::{check, paths, Result};
use codevalanche_agent_runtime::acp_connections::store;
use codevalanche_ai_connections::configured::{identity, managed};
use serde_json::{json, Value};
use std::path::Path;

const MANAGED: &str = "managed-connection-configuration/state.json";
const ANCHOR: &str = "managed-connection-configuration.anchor.json";
fn slot(name: &str) -> Option<&str> {
    name.strip_prefix("configured-connection-identities/")?
        .strip_suffix(".json")
        .filter(|s| identity::SLOTS.contains(s))
}

pub fn allowed(name: &str) -> bool {
    matches!(name, MANAGED | ANCHOR | store::FILE) || slot(name).is_some()
}

pub fn record(name: &str, doc: Value) -> Result<Vec<u8>> {
    check(doc["schemaVersion"] == 1)?;
    let mut out = json!({"schemaVersion":1});
    if let Some(slot) = slot(name) {
        check(doc["slot"] == slot && store::instance_id(&doc["configuredConnectionId"]))?;
        out["slot"] = json!(slot);
        out["configuredConnectionId"] = doc["configuredConnectionId"].clone();
    } else {
        if matches!(name, ANCHOR | MANAGED) {
            out["storeId"] = doc["storeId"].clone();
        }
        if name == MANAGED {
            out["requests"] = json!([]);
        }
        if name != ANCHOR {
            let mut rows = Vec::new();
            for entry in doc["entries"].as_array().ok_or("entries")? {
                let mut row = json!({"connectionId":entry["connectionId"],"revision":entry["revision"],
                    "label":entry["label"],"enabledForNewRuns":false,"detached":entry["detached"].as_bool().unwrap_or(false)});
                if name == store::FILE {
                    for key in [
                        "schemaVersion",
                        "agentId",
                        "requestId",
                        "requestFingerprint",
                        "registryRevision",
                    ] {
                        row[key] = entry[key].clone();
                    }
                    row["state"] = json!("pending");
                    for key in ["launch", "installation", "probe", "error"] {
                        row[key] = Value::Null;
                    }
                } else {
                    row["sourceKey"] = entry["sourceKey"].clone();
                    if let Some(policy) = entry.get("policyRevision") {
                        row["policyRevision"] = policy.clone();
                    }
                }
                rows.push(row);
            }
            out["entries"] = Value::Array(rows);
        }
    }
    let text = serde_json::to_string(&out)?;
    check(!crate::profile::sensitive(&text))?;
    if name == store::FILE {
        store::parse_state(&text)?;
    }
    Ok(text.into_bytes())
}

pub fn verify(root: &Path) -> Result<()> {
    let env = identity::Env::new(root.to_str());
    check(paths::exists(&root.join(ANCHOR))? == paths::exists(&root.join(MANAGED))?)?;
    managed::read_policy(&env).ok_or("managed")?;
    for slot in identity::SLOTS {
        if paths::exists(&root.join(format!("configured-connection-identities/{slot}.json")))? {
            identity::read_slot(&env, slot).ok_or("identity")?;
        }
    }
    store::read_all(root)?;
    Ok(())
}
