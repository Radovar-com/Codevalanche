//! Native Projects startup probe and active-run markers.
use crate::{fs, recovery, ProjectsContext, ProjectsError, ProjectsResult};
use chrono::DateTime;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn driver_id(id: &str) -> bool {
    id.starts_with("cwad_")
        && id.len() > 5
        && id[5..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
fn driver_root(ctx: &ProjectsContext, m: &Value, id: &str) -> ProjectsResult<PathBuf> {
    if !driver_id(id) {
        return Err(ProjectsError::new(
            400,
            "invalid_driver_id",
            "Invalid workspace agent driver run id.",
        ));
    }
    let root = ctx.metadata_root(m)?;
    fs::checked_path(&root, &format!(".creator/agent-loop-drivers/{id}"), true)
}
fn timestamp(value: &Value) -> Option<i64> {
    DateTime::parse_from_rfc3339(value.as_str()?)
        .ok()
        .map(|v| v.timestamp_millis())
}
fn valid_metadata(v: &Value) -> bool {
    if !v.is_object()
        || !matches!(v["v"].as_u64(), Some(1 | 2))
        || !driver_id(v["driverRunId"].as_str().unwrap_or(""))
    {
        return false;
    }
    if v["ownerId"].as_str().is_none_or(|s| s.trim().is_empty())
        || !matches!(
            v["concurrency"].as_str(),
            Some("workspace_writer" | "read_only" | "native_full")
        )
        || v["processId"]
            .as_u64()
            .is_none_or(|p| p == 0 || p > u32::MAX as u64)
    {
        return false;
    }
    if ["startedAt", "heartbeatAt", "expiresAt"]
        .iter()
        .any(|k| timestamp(&v[*k]).is_none())
        || (!v["wallClockExpiresAt"].is_null() && timestamp(&v["wallClockExpiresAt"]).is_none())
    {
        return false;
    }
    if v["v"] == 2 {
        if v["processStartFingerprint"].as_str().is_none_or(|s| {
            s.len() != 64
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }) {
            return false;
        }
    } else if v.get("processStartFingerprint").is_some() {
        return false;
    }
    if !matches!(
        v["lifecycle"].as_str(),
        Some("running" | "suspended_quota" | "terminal")
    ) {
        return false;
    }
    if v["lifecycle"] == "running"
        && [
            "terminalAt",
            "terminalReason",
            "suspendedAt",
            "quotaCheckpointId",
            "quotaResetAt",
        ]
        .iter()
        .any(|k| v.get(*k).is_some())
    {
        return false;
    }
    let allowed = [
        "v",
        "driverRunId",
        "ownerId",
        "conversationId",
        "concurrency",
        "concurrencyProtocolVersion",
        "processId",
        "startedAt",
        "heartbeatAt",
        "expiresAt",
        "wallClockExpiresAt",
        "lifecycle",
        "processStartFingerprint",
        "quotaResumeFromSeq",
        "terminalAt",
        "terminalReason",
        "suspendedAt",
        "quotaCheckpointId",
        "quotaResetAt",
    ];
    !v.as_object()
        .unwrap()
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
}
pub fn own_fingerprint() -> Option<String> {
    recovery::process_fingerprint(std::process::id())
}

pub fn workspace_storage_probe(ctx: &ProjectsContext) -> Value {
    let check = (|| -> ProjectsResult<()> {
        std::fs::create_dir_all(&ctx.storage_root)?;
        fs::assert_physical_directory(&ctx.storage_root)?;
        let _ = std::fs::read_dir(&ctx.storage_root)?;
        let probe = ctx
            .storage_root
            .join(format!(".readiness-{}", uuid::Uuid::new_v4()));
        let file = codevalanche_fs_journal::atomic::create_new_handle(&probe)?;
        drop(file);
        std::fs::remove_file(probe)?;
        Ok(())
    })();
    if check.is_ok() {
        json!({"name":"workspace_storage","status":"pass"})
    } else {
        json!({"name":"workspace_storage","status":"fail","message":"Workspace storage root is not readable and writable."})
    }
}

pub fn write_active_metadata(
    ctx: &ProjectsContext,
    m: &Value,
    metadata: &Value,
) -> ProjectsResult<()> {
    if !valid_metadata(metadata) {
        return Err(ProjectsError::new(
            400,
            "invalid_driver_metadata",
            "Invalid workspace agent driver metadata.",
        ));
    }
    let root = driver_root(ctx, m, metadata["driverRunId"].as_str().unwrap())?;
    let marker = root
        .parent()
        .unwrap()
        .join("active-runs")
        .join(root.file_name().unwrap());
    let new_marker = metadata["lifecycle"] == "running" && !marker.exists();
    if metadata["lifecycle"] == "running" {
        fs::write_atomic(&marker, b"")?;
    }
    if let Err(error) = fs::write_json(&root.join("driver.json"), metadata) {
        if new_marker {
            let _ = std::fs::remove_file(&marker);
        }
        return Err(error);
    }
    if metadata["lifecycle"] != "running" && marker.exists() {
        std::fs::remove_file(marker)?;
    }
    Ok(())
}

fn journal_stopped(root: &Path) -> ProjectsResult<bool> {
    let path = root.join("stream.jsonl");
    if !path.exists() {
        return Ok(false);
    }
    let source = std::fs::read_to_string(&path)?;
    let mut stopped = false;
    let mut last = String::new();
    for (index, line) in source.lines().filter(|s| !s.is_empty()).enumerate() {
        let record: Value = serde_json::from_str(line)?;
        if record.as_object().is_none_or(|o| o.len() != 4)
            || record["v"] != 1
            || record["seq"].as_u64() != Some(index as u64 + 1)
            || timestamp(&record["recordedAt"]).is_none()
            || !record["event"]["data"].is_object()
        {
            return Err(ProjectsError::new(
                500,
                "driver_stream_corrupt",
                "Workspace agent driver stream is corrupt.",
            ));
        }
        last = record["event"]["type"].as_str().unwrap_or("").to_owned();
        if matches!(last.as_str(), "final_result" | "error") {
            stopped = true
        }
    }
    Ok(stopped || last == "subscription_quota_paused")
}
pub fn list_active_runs(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    let metadata = ctx.metadata_root(m)?;
    let drivers = metadata.join(".creator/agent-loop-drivers");
    let markers = drivers.join("active-runs");
    if !markers.exists() {
        return Ok(json!([]));
    }
    fs::assert_physical_directory(&markers)?;
    let mut names = std::fs::read_dir(&markers)?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|id| driver_id(id))
        .collect::<Vec<_>>();
    names.sort();
    let now = DateTime::parse_from_rfc3339(&ctx.timestamp()?)
        .unwrap()
        .timestamp_millis();
    let mut runs = vec![];
    for id in names {
        let root = driver_root(ctx, m, &id)?;
        let stopped = match journal_stopped(&root) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if stopped {
            let _ = std::fs::remove_file(markers.join(&id));
            continue;
        }
        let data = match fs::read_json(&root.join("driver.json")) {
            Ok(v) if valid_metadata(&v) && v["driverRunId"] == id => v,
            _ => continue,
        };
        if data["lifecycle"] != "running" {
            let _ = std::fs::remove_file(markers.join(&id));
            continue;
        }
        let expires = timestamp(&data["expiresAt"]).unwrap();
        let live = if expires.saturating_add(2000) > now {
            true
        } else if data["v"] == 2 {
            let pid = data["processId"].as_u64().unwrap() as u32;
            recovery::process_matches(pid, data["processStartFingerprint"].as_str().unwrap())
        } else {
            false
        };
        if live {
            runs.push(json!({"driverRunId":id,"conversationId":data["conversationId"].as_str().map(str::trim).filter(|s|!s.is_empty()),"startedAt":data["startedAt"],"heartbeatAt":data["heartbeatAt"]}));
        }
    }
    Ok(Value::Array(runs))
}
pub fn has_active_runs(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<bool> {
    if !list_active_runs(ctx, m)?.as_array().unwrap().is_empty() {
        return Ok(true);
    }
    let queues = ctx.metadata_root(m)?.join(".creator/prompt-queues");
    if !queues.exists() {
        return Ok(false);
    }
    fs::assert_physical_directory(&queues)?;
    for entry in std::fs::read_dir(queues)? {
        let entry = entry?;
        if entry.file_type()?.is_file() && entry.path().extension().is_some_and(|e| e == "json") {
            let q = fs::read_json(&entry.path())?;
            if q["items"].as_array().is_some_and(|items| {
                items.iter().any(|item| {
                    matches!(
                        item["status"].as_str(),
                        Some("queued" | "dispatching" | "running")
                    )
                })
            }) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
