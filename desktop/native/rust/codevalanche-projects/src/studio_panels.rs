use crate::compare::replies::{self as wire, Success};
use crate::{files, fs, snapshots, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
    path::Path,
    sync::{Mutex, OnceLock},
};
type DurabilityCache = BTreeMap<String, (String, Value)>;
fn durability_cache() -> &'static Mutex<DurabilityCache> {
    static CACHE: OnceLock<Mutex<DurabilityCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BTreeMap::new()))
}
fn stamp(path: &Path) -> String {
    match std::fs::metadata(path) {
        Ok(m) => format!(
            "{}:{}:{}",
            if m.is_dir() { "d" } else { "f" },
            m.len(),
            m.modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ),
        Err(e) => format!("{:?}", e.kind()),
    }
}
/// An unresolved legacy journal depends on the contents of every target.
/// Only reuse a clean result while the journal is still absent.
fn durability_evidence(root: &Path, storage: &Path) -> Option<String> {
    if storage.join(".creator/mutation-journal.json").try_exists().ok()? {
        return None;
    }
    let mut parts = Vec::new();
    for name in ["journal", "staging"] {
        let dir = root.join(".creator/mutations").join(name);
        match std::fs::read_dir(&dir) {
            Ok(entries) => {
                let mut described = entries
                    .map(|entry| {
                        let entry = entry.ok()?;
                        let file = entry.file_name();
                        let file = file.to_string_lossy();
                        // On Windows an exclusive handle changes no timestamp or
                        // length. Check read access without reading the segment.
                        #[cfg(windows)]
                        if name == "journal" && file.starts_with("journal-") && file.ends_with(".log") {
                            use std::os::windows::fs::OpenOptionsExt;
                            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
                            std::fs::OpenOptions::new().read(true)
                                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(entry.path()).ok()?;
                        }
                        Some(format!("{file}:{}", stamp(&entry.path())))
                    })
                    .collect::<Option<Vec<_>>>()?;
                described.sort();
                parts.push(format!("{name}:[{}]", described.join(",")));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => parts.push(format!("{name}:absent")),
            Err(_) => return None,
        }
    }
    Some(parts.join("|"))
}
fn previews() -> &'static Mutex<BTreeMap<String, Value>> {
    static S: OnceLock<Mutex<BTreeMap<String, Value>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(BTreeMap::new()))
}
fn preview_key(ctx: &ProjectsContext, m: &Value) -> String {
    format!(
        "{}\0{}\0{}",
        ctx.storage_root.display(),
        ctx.tenant_id,
        m["id"].as_str().unwrap_or("")
    )
}
/// The trusted in-process preview owner supplies its current snapshot, or null
/// to explicitly confirm that no preview is running. HTTP bodies never call this.
pub fn set_preview_session(ctx: &ProjectsContext, m: &Value, session: Value) -> ProjectsResult<()> {
    ctx.root(m)?;
    if !session.is_null() && session["workspaceId"] != m["id"] {
        return Err(ProjectsError::new(
            400,
            "preview_workspace_mismatch",
            "Preview session belongs to another workspace.",
        ));
    }
    previews()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(preview_key(ctx, m), session);
    Ok(())
}
fn preview(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    let value = previews()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&preview_key(ctx, m))
        .cloned()
        .ok_or_else(|| {
            ProjectsError::new(
                500,
                "preview_state_unavailable",
                "Preview session state is unavailable from the trusted host.",
            )
        })?;
    if !value.is_null() {
        return Ok(value);
    }
    Ok(
        json!({"workspaceId":m["id"],"status":"idle","url":null,"port":null,"pid":null,"logPath":ctx.metadata_root(m)?.join(".creator/preview.log"),"startedAt":null,"updatedAt":m["updatedAt"],"error":null,"runtimeKind":null,"sourceEntrypoint":null}),
    )
}
pub fn read(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    ctx.root(m)?;
    let preview = preview(ctx, m)?;
    let index = snapshots::read_index(ctx, m)?;
    let latest = index["snapshots"].as_array().and_then(|s| s.last());
    let status = durability(ctx, m)?;
    let unavailable = native_unavailable(&status["rustRecovery"]);
    let durability = wire::Durability::read(&status, unavailable)
        .ok_or_else(|| ProjectsError::new(500, "workspace_durability_invalid", "workspace_durability_invalid"))?;
    Ok(wire::Panels::write(wire::PanelReply {
        ok: Success,
        panels: wire::PanelStatus {
            preview: wire::object(preview)?,
            snapshot: latest.and_then(|s| s["id"].as_str()).map(str::to_owned),
            durability,
            ledger: wire::object(ledger(ctx, m)?)?,
        },
    }))
}
/// The caller owns the project's mutation lock. A miss still needs the
/// recovery pass before a manifest can be returned.
pub(crate) fn cached_durability(root: &Path, storage: &Path) -> ProjectsResult<Option<Value>> {
    fs::checked_path(root, ".creator/mutations", true)?;
    fs::checked_path(storage, ".creator/mutation-journal.json", false)?;
    let key = format!("{}\0{}", root.display(), storage.display());
    let Some(evidence) = durability_evidence(root, storage) else {
        return Ok(None);
    };
    Ok(durability_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .filter(|(cached, _)| cached == &evidence)
        .map(|(_, status)| status.clone()))
}

fn native_unavailable(report: &Value) -> bool {
    !report["failed"].as_array().is_some_and(Vec::is_empty)
}

pub fn durability(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    // Its own project only: a long mutation or deletion of another project
    // no longer holds every project read (DRUM-ZI-28n).
    let _guard = match m["id"].as_str().filter(|id| !id.is_empty()) {
        Some(id) => files::project_mutation_lock(id),
        None => files::mutation_lock(),
    };
    let root = ctx.root(m)?;
    let storage = ctx.metadata_root(m)?;
    if let Some(status) = cached_durability(&root, &storage)? {
        return Ok(status);
    }
    let key = format!("{}\0{}", root.display(), storage.display());
    let now = ctx.timestamp()?;
    let now_ms = chrono::DateTime::parse_from_rfc3339(&now)
        .unwrap()
        .timestamp_millis();
    let sweep = codevalanche_fs_journal::sweep::sweep_atomic_temp_files(
        &storage,
        crate::recovery::process_started_at_ms().unwrap_or(0),
    )
    .map_err(|e| ProjectsError::new(500, "mutation_recovery_failed", e.to_string()))?;
    let state = fs::checked_path(&root, ".creator/mutations", true)?;
    let mut rust = if state.exists() {
        // Also after an agent's write, which does not pass through `files`.
        crate::git::exclude::hide_app_folder(&root);
        match codevalanche_fs_journal::recovery::recover(&root, &state, now_ms, &Default::default())
        {
            Ok(report) => {
                let clean = report.is_clean();
                let mut value = serde_json::to_value(report)?;
                value["clean"] = json!(clean);
                value
            }
            Err(e) => {
                json!({"clean":false,"rolledBack":[],"leftAlone":[],"completed":[],"failed":[e.to_string()],"stagingRemoved":0,"blobsPruned":0,"freedBytes":0})
            }
        }
    } else {
        json!({"clean":true,"rolledBack":[],"leftAlone":[],"completed":[],"failed":[],"stagingRemoved":0,"blobsPruned":0,"freedBytes":0})
    };
    if rust.get("failed").is_none() {
        rust["failed"] = json!([]);
    }
    let path = storage.join(".creator/mutation-journal.json");
    let mut journal = if matches!(path.try_exists(), Ok(false)) {
        json!({"status":"clear","journal":null,"error":null})
    } else {
        match fs::read_json(&path) {
            Ok(j) if valid_journal(&j) => json!({"status":"present","journal":j,"error":null}),
            Ok(_) => {
                json!({"status":"corrupt","journal":null,"error":"Invalid workspace mutation journal"})
            }
            Err(e) => json!({"status":"corrupt","journal":null,"error":e.message}),
        }
    };
    let mut recovered = "none";
    if journal["status"] == "present" {
        let j = &journal["journal"];
        let mut all_completed = true;
        let mut all_before = true;
        let mut mixed = false;
        for f in j["files"].as_array().unwrap() {
            let p = f["relativePath"].as_str().unwrap();
            let actual = match fs::checked_path(&root, p, false)
                .and_then(|p| std::fs::read(p).map_err(Into::into))
            {
                Ok(bytes) => json!(files::tree::hash(
                    String::from_utf8_lossy(&bytes).as_bytes()
                )),
                Err(e) if e.status == 404 => Value::Null,
                Err(_) => {
                    mixed = true;
                    all_completed = false;
                    all_before = false;
                    continue;
                }
            };
            let expected = if f["action"] == "delete" {
                Value::Null
            } else {
                f["contentSha256"].clone()
            };
            if f["action"] == "write" && expected.is_null() {
                mixed = true;
            }
            all_completed &= actual == expected;
            all_before &= actual == f["previousContentSha256"];
        }
        if !mixed && !all_completed && all_before {
            std::fs::remove_file(&path)?;
            journal = json!({"status":"clear","journal":null,"error":null});
            recovered = "rolled_back";
        } else if !mixed && all_completed {
            let manifest_path = storage.join(".creator/workspace.json");
            if manifest_path.exists() {
                let mut manifest = fs::read_json(&manifest_path)?;
                if manifest["id"] == j["workspaceId"] {
                    if manifest["updatedAt"].as_str().unwrap_or("")
                        < j["createdAt"].as_str().unwrap_or("")
                    {
                        manifest["updatedAt"] = j["createdAt"].clone();
                        fs::write_json(&manifest_path, &manifest)?;
                    }
                    std::fs::remove_file(&path)?;
                    journal = json!({"status":"clear","journal":null,"error":null});
                    recovered = "completed";
                }
            }
        }
    }
    if let Some(newest) = rust["completed"].as_array().and_then(|entries| {
        entries
            .iter()
            .filter_map(|e| e["committedAtMs"].as_i64())
            .max()
    }) {
        let manifest_path = storage.join(".creator/workspace.json");
        if manifest_path.exists() {
            let mut manifest = fs::read_json(&manifest_path)?;
            let current = manifest["updatedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|t| t.timestamp_millis())
                .unwrap_or(-1);
            if current < newest {
                if let Some(stamp) = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(newest)
                {
                    manifest["updatedAt"] =
                        json!(stamp.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                    fs::write_json(&manifest_path, &manifest)?;
                }
            }
        }
    }
    let interrupted = journal["status"] != "clear" || native_unavailable(&rust);
    let status = json!({"interruptedMutation":interrupted,"journal":journal,"recoveredMutation":recovered,"staleTempFilesRemoved":sweep.removed_paths.len(),"staleTempFilePaths":sweep.removed_paths,"checkedAt":now,"rustRecovery":rust});
    let evidence = if interrupted { None } else { durability_evidence(&root, &storage) };
    let mut cache = durability_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(evidence) = evidence {
        cache.insert(key, (evidence, status.clone()));
    } else {
        cache.remove(&key);
    }
    Ok(status)
}
fn valid_journal(j: &Value) -> bool {
    let Some(obj) = j.as_object() else {
        return false;
    };
    if obj.len() != 9
        || j["version"] != 1
        || ![
            "workspaceId",
            "runId",
            "source",
            "actor",
            "summary",
            "createdAt",
        ]
        .iter()
        .all(|k| j[*k].as_str().is_some_and(|s| !s.is_empty()))
        || (!j["turnId"].is_null() && !j["turnId"].is_string())
    {
        return false;
    }
    j["files"].as_array().is_some_and(|files| {
        !files.is_empty()
            && files.iter().all(|f| {
                f.as_object().is_some_and(|o| o.len() == 4)
                    && f["relativePath"].as_str().is_some_and(|s| !s.is_empty())
                    && ["write", "delete"].contains(&f["action"].as_str().unwrap_or(""))
                    && ["contentSha256", "previousContentSha256"]
                        .iter()
                        .all(|k| f[*k].is_null() || f[*k].is_string())
            })
    })
}
fn doc(ctx: &ProjectsContext, m: &Value, name: &str) -> ProjectsResult<Value> {
    let p = ctx.metadata_root(m)?.join(".creator").join(name);
    if !p.exists() {
        return Ok(Value::Null);
    }
    let (source, verified) = match fs::open_verified(&p) {
        Ok(mut file) => {
            let mut source = String::new();
            file.read_to_string(&mut source)?;
            (source, true)
        }
        // Keep the original read and error order when the checked open fails.
        Err(_) => (std::fs::read_to_string(&p)?, false),
    };
    if source.trim().is_empty() && name != "archive-deletions.json" {
        return Ok(Value::Null);
    }
    let value = if verified {
        serde_json::from_slice(source.as_bytes())?
    } else {
        fs::read_json(&p)?
    };
    super::history::normalize(
        match name {
            "activity.json" => "activity",
            "agent-tools.json" => "tools",
            "agent-loops.json" => "loops",
            _ => "archive",
        },
        &value,
    )
}
fn readable_paths(paths: impl Iterator<Item = Value>) -> Vec<Value> {
    let mut seen = BTreeSet::new();
    paths
        .filter(|p| {
            p.as_str()
                .is_some_and(|p| files::tree::readable(p).is_ok() && seen.insert(p.to_owned()))
        })
        .collect()
}
fn vals(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}
fn status(v: &Value) -> &str {
    match v.as_str().unwrap_or("") {
        "blocked" | "fail" | "failed" => "blocked",
        "warn" | "not_run" | "skipped" | "completed_with_warnings" => "warn",
        _ => "pass",
    }
}
pub fn ledger(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    let activity = doc(ctx, m, "activity.json")?;
    let loops = doc(ctx, m, "agent-loops.json")?;
    let tools = doc(ctx, m, "agent-tools.json")?;
    let deleted = doc(ctx, m, "archive-deletions.json")?;
    let mut entries = Vec::new();
    for mut e in vals(&loops["runs"]) {
        if vals(&deleted).iter().any(|d| {
            (!e["conversationId"].is_null() && d["conversationId"] == e["conversationId"])
                || vals(&d["runIds"]).iter().any(|id| id == &e["id"])
        }) {
            continue;
        }
        if e.get("mode").is_none() {
            e["mode"] = json!("chat");
        }
        if e.get("verification").is_none() {
            e["verification"] = json!({"checkStatus":"not_run","conformanceIssueCount":0,"preview":{"status":"not_run"}});
        }
        if e["fallbackUsed"] == true
            && vals(&e["changedPaths"]).len() > 0
            && vals(&e["systemChangedPaths"]).is_empty()
            && vals(&e["plan"]["writePaths"]).is_empty()
            && e["plan"]["preflight"]["status"] == "blocked"
            && e["plan"]["preflight"]["acceptedWriteCount"]
                .as_u64()
                .unwrap_or(0)
                == 0
        {
            e["changedPaths"] = json!([]);
        }
        if [
            "id",
            "workspaceId",
            "prompt",
            "summary",
            "modelId",
            "startedAt",
            "completedAt",
        ]
        .iter()
        .any(|k| e[*k].as_str().is_none_or(|s| s.is_empty()))
            || !e["changedPaths"].is_array()
            || !e["fallbackUsed"].is_boolean()
            || !e["durationMs"].is_u64()
        {
            return Err(ProjectsError::new(
                500,
                "",
                "Invalid workspace agent-loop history entry.",
            ));
        }
        let finalized = e["finalization"].is_object();
        let state = if finalized {
            status(&e["finalization"]["status"])
        } else {
            status(&e["status"])
        };
        let mut details = vec![
            json!({"label":"Mode","value":e["mode"],"status":if e["mode"]=="write"{"pass"}else{"neutral"}}),
            json!({"label":"Checks","value":e["finalization"]["checks"].get("reportStatus").filter(|v|!v.is_null()).cloned().unwrap_or(e["verification"]["checkStatus"].clone()),"status":status(e["finalization"]["checks"].get("status").filter(|v|!v.is_null()).unwrap_or(&e["verification"]["checkStatus"]))}),
            json!({"label":"Preview","value":e["finalization"]["preview"].get("status").filter(|v|!v.is_null()).cloned().unwrap_or(e["verification"]["preview"]["status"].clone()),"status":status(e["finalization"]["preview"].get("status").filter(|v|!v.is_null()).unwrap_or(&e["verification"]["preview"]["status"]))}),
            json!({"label":"Conformance","value":format!("{} issue(s)",e["verification"]["conformanceIssueCount"].as_u64().unwrap_or(0)),"status":if e["verification"]["conformanceIssueCount"].as_u64().unwrap_or(0)>0{"warn"}else{"pass"}}),
        ];
        if finalized {
            details.push(json!({"label":"Finalization","value":format!("{} blocker(s), {} warning(s)",vals(&e["finalization"]["blockers"]).len(),vals(&e["finalization"]["warnings"]).len()),"status":state}));
        }
        entries.push(json!({"id":format!("agent-run:{}",e["id"].as_str().unwrap_or("")),"workspaceId":m["id"],"kind":"agent_run","title":if e["fallbackUsed"]==true{"Agent loop fallback"}else{"Agent loop"},"summary":e["summary"],"status":state,"relatedId":e["id"],"toolName":null,"changedPaths":readable_paths(vals(&e["changedPaths"]).into_iter()),"coordinationFileDiffs":[],"details":details,"startedAt":e["startedAt"],"completedAt":e["completedAt"],"createdAt":e["completedAt"],"durationMs":e["durationMs"]}));
    }
    for e in vals(&tools["entries"]) {
        let available = [
            "list_files",
            "read_file",
            "write_file",
            "edit_file",
            "apply_operations",
            "run_checks",
            "run_command",
            "run_preview",
            "get_preview",
            "browser_observe",
            "browser_screenshot",
            "browser_click",
            "browser_hover",
            "browser_scroll",
            "browser_drag",
            "browser_type",
            "browser_press",
            "browser_navigate",
            "browser_history",
            "search_codebase",
            "codevalanche_get_active_goal",
            "codevalanche_context",
            "codevalanche_capabilities",
            "codevalanche_list_conversations",
            "codevalanche_read_conversation",
            "codevalanche_read_inbox",
            "codevalanche_send_message",
            "codevalanche_create_conversation",
            "codevalanche_create_conversations",
            "codevalanche_wait_for_conversations",
            "codevalanche_interrupt_conversation",
            "codevalanche_diagnose_run",
            "codevalanche_list_automations",
            "codevalanche_read_automation",
            "codevalanche_list_automation_runs",
            "codevalanche_set_automation_enabled",
        ];
        if !available.contains(&e["toolName"].as_str().unwrap_or("")) {
            continue;
        }
        if ["id", "workspaceId", "summary", "startedAt", "completedAt"]
            .iter()
            .any(|k| e[*k].as_str().is_none_or(|s| s.is_empty()))
            || !e["changedPaths"].is_array()
            || !e["writeAccess"].is_boolean()
            || !e["durationMs"].is_u64()
            || !["success", "error"].contains(&e["status"].as_str().unwrap_or(""))
        {
            return Err(ProjectsError::new(
                500,
                "",
                "Invalid workspace agent-tool history entry.",
            ));
        }
        if contains_protected(&e["input"], "") {
            continue;
        }
        let summary = e["summary"].as_str().unwrap_or("");
        let state = if e["status"] == "error"
            || regex::Regex::new(r"(?i-u:\b(fail|failed|blocked)\b)")
                .unwrap()
                .is_match(summary)
        {
            "blocked"
        } else if regex::Regex::new(r"(?i-u:\b(warn|warning|skipped|not_run)\b)")
            .unwrap()
            .is_match(summary)
        {
            "warn"
        } else {
            "pass"
        };
        let tool = e["toolName"].as_str().unwrap_or("");
        let title = tool
            .split('_')
            .map(|s| {
                let mut c = s.chars();
                c.next()
                    .map(|x| format!("{}{}", x.to_uppercase(), c.as_str()))
                    .unwrap_or_default()
            })
            .collect::<Vec<_>>()
            .join(" ");
        entries.push(json!({"id":format!("tool-call:{}",e["id"].as_str().unwrap_or("")),"workspaceId":m["id"],"kind":"tool_call","title":title,"summary":e["summary"],"status":state,"relatedId":e["id"],"toolName":tool,"changedPaths":readable_paths(vals(&e["changedPaths"]).into_iter()),"coordinationFileDiffs":[],"details":[{"label":"Tool","value":tool,"status":if e["writeAccess"]==true{"warn"}else{"neutral"}},{"label":"Result","value":e["status"],"status":if e["status"]=="error"{"blocked"}else{"pass"}}],"startedAt":e["startedAt"],"completedAt":e["completedAt"],"createdAt":e["completedAt"],"durationMs":e["durationMs"]}));
    }
    for e in vals(&activity["entries"]) {
        if ["id", "workspaceId", "summary", "createdAt"]
            .iter()
            .any(|k| e[*k].as_str().is_none_or(|s| s.is_empty()))
            || !e["fileChanges"].is_array()
            || !["system", "user", "assistant"].contains(&e["actor"].as_str().unwrap_or(""))
        {
            return Err(ProjectsError::new(
                500,
                "",
                "Invalid workspace activity entry.",
            ));
        }
        let source = e["source"].as_str().unwrap_or("");
        let title = match source {
            "workspace_create" => "Project created",
            "file_save" => "File saved",
            "assistant_turn" => "Assistant turn",
            "ai_usage" => "AI usage",
            "agent_tool" => "Agent tool write",
            "snapshot_restore" => "Snapshot restored",
            "file_operation" => "File operation",
            _ => source,
        };
        let paths = readable_paths(
            vals(&e["fileChanges"])
                .into_iter()
                .map(|f| f["path"].clone()),
        );
        let details = vec![
            json!({"label":"Source","value":source,"status":"neutral"}),
            json!({"label":"Actor","value":e["actor"],"status":if e["actor"]=="assistant"{"pass"}else{"neutral"}}),
        ];
        let diffs = vals(&e["metadata"]["coordination"]["changedFileDiffs"])
            .into_iter()
            .filter(|f| {
                f["path"]
                    .as_str()
                    .is_some_and(|p| files::tree::readable(p).is_ok())
            })
            .collect::<Vec<_>>();
        let mut entry = json!({"id":format!("workspace-activity:{}",e["id"].as_str().unwrap_or("")),"workspaceId":m["id"],"kind":"workspace_activity","title":title,"summary":e["summary"],"status":if source=="ai_usage"{"neutral"}else{"pass"},"relatedId":e["turnId"],"toolName":null,"changedPaths":paths,"coordinationFileDiffs":diffs,"details":details,"startedAt":null,"completedAt":e["createdAt"],"createdAt":e["createdAt"],"durationMs":null});
        if source == "agent_coordination" {
            coordination(&e, &mut entry);
        }
        entries.push(entry);
    }
    entries.sort_by(|a, b| {
        b["createdAt"]
            .as_str()
            .unwrap_or("")
            .cmp(a["createdAt"].as_str().unwrap_or(""))
    });
    entries.truncate(80);
    Ok(
        json!({"workspaceId":m["id"],"workspaceName":m["name"],"sourceOfTruth":"derived_from_workspace_histories","summary":{"entryCount":entries.len(),"agentRunCount":entries.iter().filter(|e|e["kind"]=="agent_run").count(),"toolCallCount":entries.iter().filter(|e|e["kind"]=="tool_call").count(),"workspaceActivityCount":entries.iter().filter(|e|e["kind"]=="workspace_activity").count(),"blockedCount":entries.iter().filter(|e|e["status"]=="blocked").count(),"warningCount":entries.iter().filter(|e|e["status"]=="warn").count()},"entries":entries,"generatedAt":ctx.timestamp()?}),
    )
}
fn contains_protected(v: &Value, key: &str) -> bool {
    match v {
        Value::String(s) => {
            regex::Regex::new(r"(?i-u:paths?$)").unwrap().is_match(key)
                && files::tree::readable(s).is_err()
        }
        Value::Array(a) => a.iter().any(|v| contains_protected(v, key)),
        Value::Object(o) => o.iter().any(|(k, v)| contains_protected(v, k)),
        _ => false,
    }
}
/// What a coordination row of the activity ledger is: the project changed under
/// the agent, or the person's choice after that. The screen filters by this code
/// and never by the row's English title.
pub const LEDGER_COORDINATION_CODES: [&str; 2] = ["advisory", "recovery"];
fn coordination(e: &Value, out: &mut Value) {
    let summary = e["summary"].as_str().unwrap_or("");
    let user = e["actor"] == "user";
    let [advisory, recovery] = LEDGER_COORDINATION_CODES;
    out["coordination"] = json!(if user { recovery } else { advisory });
    let actions=[("User refreshed context after a stale workspace pause.","Context refreshed"),("User chose to continue the paused draft on the latest project state.","Continue on latest"),("User chose to retry the paused draft on the latest project state.","Retry paused draft"),("User chose to run the paused draft rebased on the latest project state.","Retry paused draft"),("User chose to revise the paused draft before another write run.","Answer in draft"),("Workspace revision changed before execution; the agent continued with the latest context.","Revision advisory")];
    let label = if user {
        actions
            .into_iter()
            .find(|a| summary.starts_with(a.0))
            .map(|a| a.1)
            .unwrap_or("Recovery action")
    } else {
        "Revision advisory"
    };
    out["title"] = json!(if user {
        format!("Recovery: {label}")
    } else {
        "Workspace revision advisory".into()
    });
    let mut details = out["details"].as_array().cloned().unwrap_or_default();
    details.push(json!({"label":if user{"Recovery"}else{"State"},"value":label,"status":if user{"pass"}else{"warn"}}));
    let mut paths = Vec::new();
    if let Some((_, tail)) = summary.split_once("Relevant paths:") {
        let raw = tail
            .split(" Draft:")
            .next()
            .unwrap_or("")
            .trim();
        let raw = raw.strip_suffix('.').unwrap_or(raw);
        let more = regex::Regex::new(r"(?i)\s+and\s+\d+\s+more$").unwrap();
        let raw = more.replace(raw, "");
        paths = readable_paths(raw.split(',').map(str::trim).map(|s| json!(s)));
    }
    if out["changedPaths"].as_array().is_none_or(|p| p.is_empty()) {
        out["changedPaths"] = json!(paths);
    }
    if let Some(path) = paths.first() {
        details.push(json!({"label":"Path","value":path,"status":"neutral"}));
    }
    if let Some((_, draft)) = summary.split_once(" Draft:") {
        let draft = draft.trim();
        let draft = draft.strip_suffix('.').unwrap_or(draft).trim();
        if !draft.is_empty() {
            details.push(json!({"label":"Draft","value":draft,"status":"neutral"}));
        }
    }
    out["details"] = json!(details);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The sentences are the ones the agent runtime writes; the screen reads
    /// the same cases.
    #[test]
    fn the_ledger_finds_the_choice_the_paths_and_the_draft_in_the_sentence() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../../../tests/fixtures/both-sides/projects.json")).unwrap();
        for case in cases["coordinationSummaries"].as_array().unwrap() {
            let mut row = json!({"details":[],"changedPaths":[]});
            coordination(&json!({"summary":case["summary"],"actor":"user"}), &mut row);
            assert_eq!(row["title"], json!(format!("Recovery: {}", case["label"].as_str().unwrap())));
            assert_eq!(row["changedPaths"], case["relevantPaths"]);
            let draft = row["details"].as_array().unwrap().iter().find(|d| d["label"] == "Draft");
            assert_eq!(draft.map_or(&Value::Null, |d| &d["value"]), &case["promptPreview"]);
        }
    }
}
