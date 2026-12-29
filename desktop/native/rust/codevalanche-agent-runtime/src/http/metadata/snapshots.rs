//! Compatible qualified permission snapshot format. Invalid slots are discarded;
//! no unsupported or guessed profile is promoted into a qualified catalog.
use super::permissions::PermissionProfile;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
pub fn slot(tenant: &str, user: &str, connection: &str, harness: &str, workspace: &str) -> String {
    let connection = if connection.is_empty() {
        "default"
    } else {
        connection
    };
    let mut pieces = vec![json!(tenant), json!(user), json!(connection)];
    if harness == "codex" {
        let bytes =
            codevalanche_projects::fs::json_stringify(&json!({"workspaceScope":workspace}), false);
        let hash = format!("{:x}", Sha256::digest(bytes.as_bytes()));
        pieces.push(json!("codex"));
        pieces.push(json!(format!("spec:{}", &hash[..32])));
    }
    codevalanche_projects::fs::json_stringify(&Value::Array(pieces), false)
}
pub fn qualified_payload(value: &Value) -> Option<Value> {
    if value["ok"] != true || value["providerSupported"] != true {
        return None;
    }
    let harness = value["harnessId"].as_str()?;
    if !matches!(harness, "codex" | "claude-code") {
        return None;
    }
    let profiles = value["profiles"].as_array()?;
    if profiles.len() > 64 {
        return None;
    }
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    for row in profiles {
        let id = row["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.trim() == *s && s.encode_utf16().count() <= 256)?;
        if !seen.insert(id.to_owned()) {
            return None;
        }
        let allowed = row["allowed"].as_bool()?;
        if harness == "claude-code" && !allowed {
            return None;
        }
        let description = row
            .get("description")
            .filter(|v| !v.is_null())
            .map(|v| v.as_str())
            .flatten();
        if row.get("description").is_some_and(|v| {
            !v.is_null() && (!v.is_string() || v.as_str().unwrap().encode_utf16().count() > 512)
        }) {
            return None;
        }
        rows.push(PermissionProfile { id: id.into(), description: description.map(str::to_owned), allowed });
    }
    let mut out = json!({"ok":true,"harnessId":harness,"providerSupported":true,"profiles":rows});
    if let Some(vocab) = value.get("vocabularyProfileIds") {
        let ids = vocab.as_array()?;
        if ids.len() > 64 {
            return None;
        }
        let mut unique = HashSet::new();
        for id in ids {
            let s = id
                .as_str()
                .filter(|s| !s.is_empty() && s.trim() == *s && s.encode_utf16().count() <= 256)?;
            if !unique.insert(s) {
                return None;
            }
        }
        out["vocabularyProfileIds"] = vocab.clone();
    }
    if let Some(dropped) = value.get("droppedEntryCount") {
        if dropped.as_u64().is_none_or(|v| v > 64) {
            return None;
        }
        out["droppedEntryCount"] = dropped.clone();
    }
    Some(out)
}
pub fn read(profile: &std::path::Path, slot: &str) -> Option<Value> {
    let path =
        codevalanche_projects::fs::checked_path(profile, "permissions-route-snapshot.json", false)
            .ok()?;
    let doc = codevalanche_projects::fs::read_json(&path).ok()?;
    if doc["schema"] != "codevalanche.desktop.permissions-route-snapshot@1" {
        return None;
    }
    let entry = doc["slots"].get(slot)?;
    entry["storedAtMs"].as_f64()?;
    qualified_payload(&entry["payload"])
}
pub fn write(
    profile: &std::path::Path,
    slot: &str,
    payload: &Value,
    now_ms: i64,
) -> Result<(), String> {
    let payload = qualified_payload(payload).ok_or("permission_snapshot_invalid")?;
    let path =
        codevalanche_projects::fs::checked_path(profile, "permissions-route-snapshot.json", true)
            .map_err(|_| "permission_snapshot_unavailable")?;
    let old = codevalanche_projects::fs::read_json(&path).unwrap_or(Value::Null);
    let mut slots = serde_json::Map::new();
    if old["schema"] == "codevalanche.desktop.permissions-route-snapshot@1" {
        if let Some(entries) = old["slots"].as_object() {
            for (key, entry) in entries {
                if entry["storedAtMs"].as_f64().is_some() {
                    if let Some(value) = qualified_payload(&entry["payload"]) {
                        slots.insert(
                            key.clone(),
                            json!({"storedAtMs":entry["storedAtMs"],"payload":value}),
                        );
                    }
                }
            }
        }
    }
    slots.insert(slot.into(), json!({"storedAtMs":now_ms,"payload":payload}));
    let mut entries: Vec<_> = slots.into_iter().collect();
    entries.sort_by(|a, b| {
        b.1["storedAtMs"]
            .as_f64()
            .unwrap_or(0.0)
            .total_cmp(&a.1["storedAtMs"].as_f64().unwrap_or(0.0))
    });
    entries.truncate(64);
    let document = json!({"schema":"codevalanche.desktop.permissions-route-snapshot@1","slots":entries.into_iter().collect::<serde_json::Map<String,Value>>()});
    codevalanche_projects::fs::write_atomic(
        &path,
        codevalanche_projects::fs::json_stringify(&document, false).as_bytes(),
    )
    .map_err(|_| "permission_snapshot_unavailable".to_owned())
}

// Owner, 9 Nov 2026 (1.1.41 boot: one permissions read took 14.8 s): the
// mode Claude itself starts in is read by starting the Claude CLI, which took
// 1.3-15 s each time the picker asked. Its last answer is kept here so the
// picker is answered at once and the CLI is asked again behind it.
const MODE_FILE: &str = "permissions-harness-mode-snapshot.json";
const MODE_SCHEMA: &str = "codevalanche.desktop.permissions-harness-mode-snapshot@1";

pub fn mode_slot(tenant: &str, user: &str, harness: &str, driver: &str, connection: &str, workspace: &str) -> String {
    codevalanche_projects::fs::json_stringify(&json!([tenant, user, harness, driver, connection, workspace]), false)
}
/// A reported mode as `claude_initialize_mode` makes it, or null.
fn qualified_mode(harness: &str, value: &Value) -> Option<Option<Value>> {
    if value.is_null() {
        return Some(None);
    }
    let id = value["modeId"].as_str()?;
    let body = id.strip_prefix(':').unwrap_or(id);
    let valid = value["harnessId"] == harness
        && value.as_object()?.len() == 2
        && body.len() <= 64
        && body.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && body.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    valid.then(|| Some(value.clone()))
}
/// `None` when nothing qualified was kept; `Some(None)` when the harness said
/// it reports no mode.
pub fn read_mode(profile: &std::path::Path, harness: &str, slot: &str) -> Option<Option<Value>> {
    let path = codevalanche_projects::fs::checked_path(profile, MODE_FILE, false).ok()?;
    let doc = codevalanche_projects::fs::read_json(&path).ok()?;
    if doc["schema"] != MODE_SCHEMA {
        return None;
    }
    let entry = doc["slots"].get(slot)?;
    entry["storedAtMs"].as_f64()?;
    qualified_mode(harness, entry.get("mode")?)
}
pub fn write_mode(profile: &std::path::Path, harness: &str, slot: &str, mode: &Option<Value>, now_ms: i64) -> Result<(), String> {
    let mode = mode.clone().unwrap_or(Value::Null);
    qualified_mode(harness, &mode).ok_or("permission_snapshot_invalid")?;
    let path = codevalanche_projects::fs::checked_path(profile, MODE_FILE, true).map_err(|_| "permission_snapshot_unavailable")?;
    let old = codevalanche_projects::fs::read_json(&path).unwrap_or(Value::Null);
    let mut entries: Vec<(String, Value)> = Vec::new();
    if old["schema"] == MODE_SCHEMA {
        for (key, entry) in old["slots"].as_object().into_iter().flatten() {
            let kept = key != slot
                && entry["storedAtMs"].as_f64().is_some()
                && entry.get("mode").is_some_and(|m| qualified_mode(m["harnessId"].as_str().unwrap_or(harness), m).is_some());
            if kept {
                entries.push((key.clone(), json!({"storedAtMs":entry["storedAtMs"],"mode":entry["mode"]})));
            }
        }
    }
    entries.push((slot.into(), json!({"storedAtMs":now_ms,"mode":mode})));
    entries.sort_by(|a, b| b.1["storedAtMs"].as_f64().unwrap_or(0.0).total_cmp(&a.1["storedAtMs"].as_f64().unwrap_or(0.0)));
    entries.truncate(64);
    let document = json!({"schema":MODE_SCHEMA,"slots":entries.into_iter().collect::<serde_json::Map<String,Value>>()});
    codevalanche_projects::fs::write_atomic(&path, codevalanche_projects::fs::json_stringify(&document, false).as_bytes())
        .map_err(|_| "permission_snapshot_unavailable".to_owned())
}
