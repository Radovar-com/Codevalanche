//! Durable wire records still read by the existing shell and release history.
use crate::{feed, storage, ActionResult};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::Path,
};

pub(crate) const FEATURES: &[&str] = &[
    "computerUse",
    "promptPrefixCache",
    "progressiveSkills",
    "toolOutputSpill",
    "stageTimers",
    "localResponseCap",
    "instructionFileCap",
    "wakeTool",
    "processMonitor",
    "trayIcon",
    "globalQuickAsk",
    "deepLinks",
    "gradualRollout",
    "installOnClose",
    "autoRollback",
    "diagnosticPack",
    "remoteModelCatalog",
    "conversationHistoryPaging",
    "diskCleanup",
    "continueLocal",
    "phoneCompanion",
];
pub(crate) fn load_remote_features(root: &Path) -> Value {
    let previous = root
        .parent()
        .map(|parent| storage::read_json(&parent.join("remote-kill-switch.json")))
        .unwrap_or(Ok(None));
    let mut features = json!({});
    let source = match previous {
        Ok(Some(previous))
            if previous["schema"] == "codevalanche.remote-kill-switch@1"
                && previous["computerUseDisabled"].is_boolean()
                && (previous["issuedAtMs"].is_null()
                    || previous["issuedAtMs"].as_i64().is_some()) =>
        {
            if let Some(entries) = previous["features"].as_object() {
                for id in FEATURES {
                    if let Some(entry) = entries.get(*id) {
                        if entry["disabled"].is_boolean()
                            && (entry["issuedAtMs"].is_null()
                                || entry["issuedAtMs"].as_i64().is_some())
                        {
                            features[*id] = entry.clone();
                        }
                    }
                }
            }
            if features["computerUse"]["disabled"] != previous["computerUseDisabled"] {
                features["computerUse"] = json!({"disabled":previous["computerUseDisabled"],"issuedAtMs":previous["issuedAtMs"]});
            }
            "persisted"
        }
        Ok(None) => "default",
        _ => {
            features["computerUse"] = json!({"disabled":true,"issuedAtMs":null});
            "persisted_unreadable"
        }
    };
    remote_state(features, source)
}
pub(crate) fn apply_remote_features(previous: &Value, body: &Value) -> Option<Value> {
    let statement = body["remoteFeatures"].as_object()?;
    let issued = statement
        .get("issuedAt")
        .and_then(Value::as_str)
        .and_then(feed::timestamp)?;
    let mut features = previous["features"].clone();
    let mut changed = false;
    for id in FEATURES {
        let disabled = match statement.get(*id).and_then(Value::as_str) {
            Some("disabled") => true,
            Some("enabled") => false,
            _ => continue,
        };
        if let Some(previous) = features[*id]["issuedAtMs"].as_i64() {
            if issued < previous || (issued == previous && !disabled) {
                continue;
            }
        }
        if features[*id]["disabled"] == disabled && features[*id]["issuedAtMs"] == issued {
            continue;
        }
        features[*id] = json!({"disabled":disabled,"issuedAtMs":issued});
        changed = true;
    }
    changed.then(|| remote_state(features, "feed"))
}
fn remote_state(features: Value, source: &str) -> Value {
    let newest = features
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
        .filter_map(|v| v["issuedAtMs"].as_i64())
        .max();
    json!({"computerUseDisabled":features["computerUse"]["disabled"]==true,"source":source,"issuedAtMs":newest,"features":features})
}
pub(crate) fn persist_remote_features(root: &Path, state: &Value) -> Result<(), String> {
    let parent = root.parent().ok_or("remote_kill_switch_persist_failed")?;
    storage::write_json(
        &parent.join("remote-kill-switch.json"),
        &json!({"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":state["computerUseDisabled"],"issuedAtMs":state["features"]["computerUse"]["issuedAtMs"],"features":state["features"]}),
    )
}

// Field order is part of this older JSON.stringify hash-chain contract.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnsignedEntry {
    schema: String,
    sequence: u64,
    previous_hash: Option<String>,
    occurred_at: String,
    event: String,
    outcome: String,
    from_version: String,
    to_version: String,
    rollout_stage: String,
    reason: String,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    #[serde(flatten)]
    unsigned: UnsignedEntry,
    hash: String,
}
fn entry_hash(entry: &UnsignedEntry) -> Result<String, String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(entry).map_err(|_| "audit_invalid")?)
    ))
}
/// The intact chain in `path`, or `None` when it is unreadable, too large,
/// torn or edited.
fn read_chain(path: &Path) -> Option<Vec<Entry>> {
    let file = storage::open_file(path, false, false).ok()?;
    let mut text = String::new();
    file.take(1_000_001).read_to_string(&mut text).ok()?;
    if text.len() > 1_000_000 {
        return None;
    }
    let mut entries: Vec<Entry> = vec![];
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let entry: Entry = serde_json::from_str(line).ok()?;
        if entry.unsigned.schema != "codevalanche-desktop-update-check-audit-v1"
            || entry.unsigned.sequence != entries.len() as u64 + 1
            || entry.hash != entry_hash(&entry.unsigned).ok()?
            || (!entries.is_empty()
                && entry.unsigned.previous_hash.as_deref() != entries.last().map(|e| e.hash.as_str()))
        {
            return None;
        }
        entries.push(entry);
    }
    Some(entries)
}
pub(crate) fn append_check(
    root: &Path,
    state: &Value,
    result: &ActionResult,
) -> Result<(), String> {
    storage::create_dir(root)?;
    let path = root.join("update-check-audit.jsonl");
    let rotated = root.join("update-check-audit.jsonl.1");
    let chain = if path.exists() { read_chain(&path) } else { Some(vec![]) };
    let previous_hash = chain.as_ref().and_then(|entries| entries.last()).map(|e| e.hash.clone());
    // A record, never a gate: a full chain, or one a crash tore or someone
    // edited, is set aside as `.1` (still readable) and a new file starts.
    let entries = match chain {
        Some(entries) if entries.len() < 500 => entries,
        _ => {
            storage::remove_file(&rotated)?;
            codevalanche_fs_journal::atomic::move_entry(&path, &rotated).map_err(|_| "audit_write_failed")?;
            vec![]
        }
    };
    let string = |key: &str| state[key].as_str().unwrap_or("").to_owned();
    let failed = !result.ok || state["status"] == "failed";
    let offered = !failed && state["status"] == "available";
    let reason = if failed {
        result
            .error
            .clone()
            .filter(|s| safe_code(s))
            .unwrap_or_else(|| "update_check_failed".into())
    } else {
        String::new()
    };
    let failure = string("failureCode");
    let unsigned = UnsignedEntry {
        schema: "codevalanche-desktop-update-check-audit-v1".into(),
        sequence: entries.len() as u64 + 1,
        previous_hash,
        occurred_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        event: if failed {
            "update_check_failed"
        } else {
            "update_check_succeeded"
        }
        .into(),
        outcome: if failed {
            if safe_code(&failure) && !failure.is_empty() {
                failure
            } else {
                reason.clone()
            }
        } else if offered {
            "update_available".into()
        } else if failure == "update_feed_not_published" {
            failure
        } else {
            "up_to_date".into()
        },
        from_version: string("currentVersion"),
        to_version: if offered {
            string("latestVersion")
        } else {
            String::new()
        },
        rollout_stage: string("rolloutStage"),
        reason,
    };
    let hash = entry_hash(&unsigned)?;
    let mut line = serde_json::to_vec(&Entry { unsigned, hash }).map_err(|_| "audit_invalid")?;
    line.push(b'\n');
    let mut file = storage::open_file(&path, true, true)?;
    use std::io::{Seek, SeekFrom};
    file.seek(SeekFrom::End(0))
        .map_err(|_| "audit_write_failed")?;
    file.write_all(&line)
        .and_then(|_| file.sync_all())
        .map_err(|_| "audit_write_failed".into())
}
fn safe_code(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}
