//! Conversation and execution-evidence projection for the browser bootstrap.
use crate::{
    Context, Result, b, now,
    registry::{self, Workspace},
    s, schema,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
pub(crate) fn ledger(w: &Workspace, name: &str, key: &str) -> Result<Vec<Value>> {
    let path = w.metadata.join(name);
    registry::checked(&path)?;
    let source = match std::fs::read_to_string(&path) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    if source.trim().is_empty() {
        return if name == "archive-deletions.json" {
            Err("Workspace ledger document must not be blank.".into())
        } else {
            Ok(vec![])
        };
    }
    let value: Value = serde_json::from_str(&source).map_err(|e| e.to_string())?;
    if key.is_empty() {
        value.as_array().cloned().ok_or("Invalid ledger".into())
    } else {
        if s(&value["workspaceId"]).is_empty() {
            return Err("Invalid ledger workspace ID".into());
        }
        value[key]
            .as_array()
            .cloned()
            .ok_or("Invalid ledger".into())
    }
}
pub(crate) fn conversations(w: &Workspace) -> Result<Vec<Value>> {
    let deleted = ledger(w, "archive-deletions.json", "")?;
    let entries = ledger(w, "conversations.json", "conversations")?;
    let mut rows = vec![];
    for entry in entries {
        let mut row = schema::parse("CodevalancheWorkspaceConversationSummarySchema", &entry)?
            .as_object()
            .ok_or("conversation object")?
            .clone();
        if !row.contains_key("titleSource") {
            row.insert(
                "titleSource".into(),
                json!(if s(&entry["title"]) == "New conversation" {
                    "placeholder"
                } else {
                    "user"
                }),
            );
        }
        let row = Value::Object(row);
        if !row["deletedAt"].is_null()
            || !row["internalVoiceParentConversationId"].is_null()
            || deleted.iter().any(|r| r["conversationId"] == row["id"])
        {
            continue;
        }
        rows.push(row)
    }
    rows.sort_by(|a, c| {
        b(&c["pinned"])
            .cmp(&b(&a["pinned"]))
            .then_with(|| s(&c["updatedAt"]).cmp(s(&a["updatedAt"])))
    });
    Ok(rows)
}
pub(crate) fn loops(w: &Workspace) -> Result<Vec<Value>> {
    let deleted = ledger(w, "archive-deletions.json", "")?;
    let mut rows = ledger(w, "agent-loops.json", "runs")?
        .iter()
        .map(|r| schema::parse("CodevalancheWorkspaceAgentLoopRunSchema", r))
        .collect::<Result<Vec<_>>>()?;
    rows.retain(|r| {
        !deleted.iter().any(|d| {
            d["conversationId"] == r["conversationId"]
                || d["runIds"]
                    .as_array()
                    .is_some_and(|ids| ids.contains(&r["id"]))
        })
    });
    for r in &mut rows {
        let id = s(&r["conversationId"]).trim();
        // A run without a chat id belongs to no chat (there is no General).
        r["conversationId"] = json!(id);
        sanitize_loop(r)
    }
    Ok(rows)
}
pub(crate) fn preference(w: &Workspace) -> Result<Value> {
    let path = w.metadata.join("studio-preferences.json");
    registry::checked(&path)?;
    let source = match std::fs::read_to_string(path) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(e) => return Err(e.to_string()),
    };
    let record: Value = match serde_json::from_str(&source) {
        Ok(v) => v,
        Err(_) => return Ok(Value::Null),
    };
    if record["schemaVersion"] != 1
        || s(&record["workspaceId"]).is_empty()
        || record.get("modelPreference").is_none()
        || chrono::DateTime::parse_from_rfc3339(s(&record["updatedAt"])).is_err()
    {
        return Ok(Value::Null);
    }
    let p = &record["modelPreference"];
    if p.is_null() {
        if record["workspaceId"] != w.manifest["id"] {
            return Err("preferences workspace mismatch".into());
        }
        return Ok(Value::Null);
    }
    let model = s(&p["modelId"]).trim();
    let effort = &p["reasoningEffort"];
    if model.is_empty()
        || model.encode_utf16().count() > 200
        || p.get("reasoningEffort").is_none()
        || (!effort.is_null() && (s(effort).is_empty() || s(effort).encode_utf16().count() > 64))
    {
        return Ok(Value::Null);
    }
    if record["workspaceId"] != w.manifest["id"] {
        return Err("preferences workspace mismatch".into());
    }
    Ok(json!({"modelId":model,"reasoningEffort":effort}))
}
fn presets() -> Value {
    json!([
        {"id":"implement-core","label":"Implement core","intent":"generate","prompt":"Implement the core product behavior for this codebase.\nChoose the stack and file layout that fit the request, then add focused tests or executable verification."},
        {"id":"add-verification","label":"Add verification","intent":"validate","prompt":"Add or improve real verification for the current codebase.\nUse the project's existing test/build tools when present; otherwise add the smallest appropriate check for this stack."},
        {"id":"tighten-handoff","label":"Tighten handoff","intent":"handoff","prompt":"Improve this codebase for developer handoff.\nClarify README usage, scripts, config, and test instructions without changing unrelated behavior."}
    ])
}
pub(crate) fn draft(w: &Workspace, c: &Context) -> Value {
    json!({"workspaceId":w.manifest["id"],"workspaceName":w.manifest["name"],"templateId":w.manifest["templateId"],"readinessStatus":"warn","entries":[],"promptPresets":presets(),"generatedAt":now(c)})
}
pub(crate) fn build(
    w: &Workspace,
    id: &str,
    row: Option<&Value>,
    all: &[Value],
    loops: &[Value],
    c: &Context,
) -> Result<Value> {
    let accepted = crate::canonical::accepted(c, s(&w.manifest["id"]), id);
    let visible = |r: &&Value| {
        s(&r["conversationId"]) == id
            && (s(&r["driverRunId"]).trim().is_empty()
                || accepted.iter().any(|a| {
                    a["runId"] == r["id"] && s(&a["driverRunId"]) == s(&r["driverRunId"]).trim()
                }))
    };
    let selected_runs: Vec<_> = loops.iter().filter(visible).collect();
    let mut messages = messages(w, id)?;
    // Coordinated runs are visible only with canonical acceptance. The native
    // reader conservatively hides records lacking that durable evidence.
    messages.retain(|m| {
        !loops.iter().any(|r| {
            r["id"] == m["runId"]
                && !s(&r["driverRunId"]).trim().is_empty()
                && !selected_runs.contains(&r)
        })
    });
    let messages = projection_messages(messages, &accepted);
    let messages = dedupe(messages);
    let activity = match registry::read(&w.metadata.join("activity.json"))? {
        Some(v) => schema::parse("CodevalancheWorkspaceActivitySchema", &v)?["entries"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
        None => vec![],
    };
    let assistant = match registry::read(&w.metadata.join("assistant-history.json"))? {
        Some(v) => schema::parse("CodevalancheWorkspaceAssistantHistorySchema", &v)?["turns"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
        None => vec![],
    };
    let file_changes = |run: &Value| -> Vec<Value> {
        activity
            .iter()
            .filter(|a| a["turnId"] == *run)
            .flat_map(|a| {
                arr(&a["fileChanges"])
                    .iter()
                    .filter(|f| readable(s(&f["path"])))
                    .cloned()
            })
            .collect()
    };
    let mut entries: Vec<Value> = vec![];
    for message in &messages {
        let run = selected_runs.iter().find(|r| r["id"] == message["runId"]);
        let origin_run = loops.iter().find(|r| r["id"] == message["runId"]);
        let related = if s(&message["role"]) == "user" {
            Value::Null
        } else {
            message["runId"].clone()
        };
        let changes = if related.is_null() {
            vec![]
        } else {
            file_changes(&related)
        };
        let paths = if let Some(run) = run {
            run["changedPaths"].clone()
        } else {
            json!(unique(
                changes.iter().map(|f| s(&f["path"]).to_owned()).collect()
            ))
        };
        let mut status = if let Some(run) = run {
            loop_status(run)
        } else {
            match s(&message["runStatus"]) {
                "completed" if s(&message["runId"]).starts_with("quick_chat_text_") => "success",
                "failed" | "cancelled" => "blocked",
                "completed" | "completed_with_warnings" => "warning",
                _ => "neutral",
            }
        };
        if status == "neutral" {
            status = match s(&message["status"]) {
                "done" => "success",
                "error" => "blocked",
                _ => "neutral",
            }
        }
        let source = if s(&message["originConversationId"]).is_empty() {
            id
        } else {
            s(&message["originConversationId"])
        };
        let mut origin = json!({"taskId":source,"providerId":provider(message,origin_run,source)});
        if source != id
            && let Some(r) = all.iter().find(|r| s(&r["id"]) == source)
            && !s(&r["title"]).trim().is_empty()
        {
            origin["taskTitle"] = json!(s(&r["title"]).trim())
        }
        let mut entry = json!({"id":format!("message:{}",s(&message["id"])),"kind":if s(&message["role"])=="user"{"user"}else{"agent"},"title":message["title"],"body":message["body"],"status":status});
        if let Some(receipt) = message.get("hasRuntimeGeneratedNormalSuccessReceipt") {
            entry["hasRuntimeGeneratedNormalSuccessReceipt"] = receipt.clone()
        }
        for (key, value) in [
            ("changedPaths", paths),
            ("changedFiles", json!(changes)),
            ("changedFileDiffs", json!([])),
            ("coordinationFileDiffs", json!([])),
            ("relatedId", message["runId"].clone()),
            ("origin", origin),
            ("createdAt", message["createdAt"].clone()),
        ] {
            entry[key] = value
        }
        if !arr(&message["attachments"]).is_empty() {
            entry["attachments"] = message["attachments"].clone()
        }
        for key in ["statusLabel", "promptOrigin", "queueRowId"] {
            if !s(&message[key]).is_empty() {
                entry[key] = message[key].clone()
            }
        }
        if !arr(&message["steerSegments"]).is_empty() {
            entry["steerSegments"] = message["steerSegments"].clone();
            if !s(&message["steerSegmentLead"]).is_empty() {
                entry["steerSegmentLead"] = message["steerSegmentLead"].clone()
            }
        }
        entries.push(entry)
    }
    let generated_activity =
        regex::Regex::new(r"(?i)\bAgent loop\s+[a-z0-9_-]+\s+(?:completed|wrote)\b")
            .expect("static pattern");
    for a in &activity {
        let source = s(&a["source"]);
        if source == "ai_usage" || source == "agent_tool" {
            continue;
        }
        let run = selected_runs.iter().find(|r| r["id"] == a["turnId"]);
        // An activity without a turn was shown only in the retired General chat.
        if a["turnId"].is_null() || run.is_none() {
            continue;
        }
        if run.is_some() || generated_activity.is_match(s(&a["summary"])) {
            continue;
        }
        let changes: Vec<Value> = arr(&a["fileChanges"])
            .iter()
            .filter(|v| readable(s(&v["path"])))
            .cloned()
            .collect();
        let title = match source {
            "workspace_create" => "Project created",
            "file_save" => "File edited",
            "assistant_turn" => "Assistant wrote files",
            "snapshot_restore" => "Snapshot restored",
            _ => source,
        };
        entries.push(json!({"id":format!("activity:{}",s(&a["id"])),"kind":match s(&a["actor"]){"assistant"=>"agent","user"=>"user",_=>"system"},"title":title,"body":a["summary"],"status":"neutral","changedPaths":changes.iter().map(|c|c["path"].clone()).collect::<Vec<_>>(),"changedFiles":changes,"changedFileDiffs":[],"coordinationFileDiffs":arr(&a["metadata"]["coordination"]["changedFileDiffs"]).iter().filter(|v|readable(s(&v["path"]))).cloned().collect::<Vec<_>>(),"relatedId":a["turnId"],"createdAt":a["createdAt"]}));
    }
    let persisted = |run: &Value| {
        messages
            .iter()
            .any(|m| s(&m["role"]) == "assistant" && m["runId"] == *run)
    };
    for t in &assistant {
        let cid = s(&t["conversationId"]);
        if cid != id
            || persisted(&t["id"])
            || loops.iter().any(|r| {
                r["id"] == t["id"]
                    && !s(&r["driverRunId"]).trim().is_empty()
                    && !selected_runs.contains(&r)
            })
        {
            continue;
        }
        entries.push(entry(
            format!("assistant-prompt:{}", s(&t["id"])),
            "user",
            "Prompt",
            s(&t["prompt"]),
            "neutral",
            &t["id"],
            &t["createdAt"],
            vec![],
            vec![],
        ));
        entries.push(entry(
            format!("assistant:{}", s(&t["id"])),
            "agent",
            if b(&t["fallbackUsed"]) {
                "Assistant fallback turn"
            } else {
                "Assistant turn"
            },
            &assistant_body(s(&t["summary"])),
            if b(&t["fallbackUsed"]) {
                "warning"
            } else {
                "success"
            },
            &t["id"],
            &t["createdAt"],
            arr(&t["changedPaths"])
                .iter()
                .filter(|v| readable(s(v)))
                .cloned()
                .collect(),
            arr(&t["fileChanges"])
                .iter()
                .filter(|v| readable(s(&v["path"])))
                .cloned()
                .collect(),
        ));
    }
    for r in selected_runs {
        if persisted(&r["id"]) {
            continue;
        }
        let prompt = if s(&r["displayPrompt"]).trim().is_empty() {
            s(&r["prompt"])
        } else {
            s(&r["displayPrompt"]).trim()
        };
        entries.push(entry(
            format!("agent-loop-prompt:{}", s(&r["id"])),
            "user",
            "Prompt",
            &annotation_prompt(prompt),
            "neutral",
            &r["id"],
            &r["startedAt"],
            vec![],
            vec![],
        ));
        let summary = s(&r["summary"]).trim();
        let summary = if summary.is_empty() {
            if s(&r["status"]) == "failed" {
                "I couldn't complete this request. Please retry or pick another model."
            } else {
                "No answer was produced."
            }
        } else {
            summary
        };
        entries.push(entry(
            format!("agent-loop:{}", s(&r["id"])),
            "agent",
            if b(&r["fallbackUsed"]) {
                "Audited agent loop fallback"
            } else {
                "Audited agent loop"
            },
            summary,
            loop_status(r),
            &r["id"],
            &r["completedAt"],
            arr(&r["changedPaths"]).to_vec(),
            file_changes(&r["id"]),
        ));
    }
    entries.sort_by(|a, b| s(&a["createdAt"]).cmp(s(&b["createdAt"])));
    let total = entries.len();
    if total > 80 {
        entries.drain(..total - 80);
    }
    snapshot_diffs(w, &mut entries, &activity)?;
    // Insertion order participates in the public revision, and follows the
    // TypeScript report envelope rather than serde's field ordering.
    let report = json!({"workspaceId":w.manifest["id"],"workspaceName":w.manifest["name"],"templateId":w.manifest["templateId"],"readinessStatus":"warn","entries":entries,"entryTotal":total,"entryLimit":80,"entriesTruncated":total>80,"promptPresets":presets(),"generatedAt":now(c),"modelId":row.map(|r|r["modelId"].clone()).unwrap_or(Value::Null),"reasoningEffort":row.map(|r|r["reasoningEffort"].clone()).unwrap_or(Value::Null),"permissionMode":row.map(|r|r["permissionMode"].clone()).unwrap_or(Value::Null),"projectlessTask":row.is_some_and(|r|!r["projectlessTaskBinding"].is_null())});
    Ok(report)
}
fn arr(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn snapshot_diffs(w: &Workspace, entries: &mut [Value], activity: &[Value]) -> Result<()> {
    use std::collections::HashMap;
    let related: Vec<Value> = entries
        .iter()
        .filter(|e| {
            !s(&e["id"]).starts_with("agent-loop-prompt:")
                && !s(&e["id"]).starts_with("assistant-prompt:")
                && s(&e["kind"]) != "user"
        })
        .filter_map(|e| {
            if e["relatedId"].is_null() {
                None
            } else {
                Some(e["relatedId"].clone())
            }
        })
        .collect();
    let activity_keys: Vec<String> = entries
        .iter()
        .filter_map(|e| s(&e["id"]).strip_prefix("activity:"))
        .filter_map(|id| activity.iter().find(|a| s(&a["id"]) == id))
        .map(snapshot_key)
        .collect();
    if related.is_empty() && activity_keys.is_empty() {
        return Ok(());
    }
    let summaries = match registry::read(&w.metadata.join("snapshots/index.json"))? {
        Some(v) => arr(&v["snapshots"]).to_vec(),
        None => return Ok(()),
    };
    let matches =
        |v: &Value| related.contains(&v["turnId"]) || activity_keys.contains(&snapshot_key(v));
    let relevant: Vec<&Value> = summaries.iter().filter(|v| matches(v)).collect();
    if relevant.is_empty() {
        return Ok(());
    }
    let latest = relevant
        .iter()
        .map(|v| s(&v["createdAt"]))
        .max()
        .unwrap_or("");
    let paths: Vec<Value> = relevant
        .iter()
        .flat_map(|v| arr(&v["changedPaths"]).iter())
        .filter(|v| readable(s(v)))
        .cloned()
        .collect();
    let mut content: HashMap<String, Value> = HashMap::new();
    let mut by_related: HashMap<String, Vec<Value>> = HashMap::new();
    let mut by_activity: HashMap<String, Vec<Value>> = HashMap::new();
    for summary in &summaries {
        if !matches(summary)
            && !(s(&summary["createdAt"]) <= latest
                && arr(&summary["changedPaths"])
                    .iter()
                    .any(|p| paths.contains(p)))
        {
            continue;
        }
        let snapshot_id = s(&summary["id"]);
        if snapshot_id.contains(['/', '\\', ':']) || snapshot_id == ".." {
            continue;
        }
        let detail = match registry::read(
            &w.metadata
                .join("snapshots")
                .join(format!("{snapshot_id}.json")),
        ) {
            Ok(Some(v)) => match schema::parse("CodevalancheWorkspaceSnapshotDetailSchema", &v) {
                Ok(v) if v["id"] == summary["id"] && v["workspaceId"] == w.manifest["id"] => v,
                _ => continue,
            },
            _ => continue,
        };
        let mut diffs = vec![];
        for file in arr(&detail["files"]) {
            let path = s(&file["path"]);
            if !readable(path) {
                continue;
            }
            let before = content.get(path).and_then(Value::as_str);
            diffs.push(crate::diff::build(path, before, file["content"].as_str()));
            content.insert(path.to_owned(), file["content"].clone());
        }
        if matches(summary) && !diffs.is_empty() {
            by_activity.insert(snapshot_key(&detail), diffs.clone());
            if !detail["turnId"].is_null() {
                by_related
                    .entry(s(&detail["turnId"]).to_owned())
                    .or_default()
                    .extend(diffs)
            }
        }
    }
    for e in entries {
        let id = s(&e["id"]).to_owned();
        if id.starts_with("assistant-prompt:")
            || id.starts_with("agent-loop-prompt:")
            || s(&e["kind"]) == "user" && !id.starts_with("activity:")
        {
            continue;
        }
        let diffs = if let Some(id) = id.strip_prefix("activity:") {
            activity
                .iter()
                .find(|a| s(&a["id"]) == id)
                .and_then(|a| by_activity.get(&snapshot_key(a)))
        } else {
            by_related.get(s(&e["relatedId"]))
        };
        if let Some(diffs) = diffs {
            e["changedFileDiffs"] = json!(diffs);
            if id.starts_with("message:") && arr(&e["changedPaths"]).is_empty() {
                e["changedPaths"] = json!(unique(
                    diffs.iter().map(|d| s(&d["path"]).to_owned()).collect()
                ))
            }
        }
    }
    Ok(())
}
fn snapshot_key(v: &Value) -> String {
    format!(
        "{}:{}:{}",
        s(&v["source"]),
        s(&v["createdAt"]),
        s(&v["summary"])
    )
}
#[expect(
    clippy::too_many_arguments,
    reason = "Follows the transcript record fields"
)]
fn entry(
    id: String,
    kind: &str,
    title: &str,
    body: &str,
    status: &str,
    related: &Value,
    created: &Value,
    paths: Vec<Value>,
    changes: Vec<Value>,
) -> Value {
    json!({"id":id,"kind":kind,"title":title,"body":body,"status":status,"changedPaths":paths,"changedFiles":changes,"changedFileDiffs":[],"coordinationFileDiffs":[],"relatedId":related,"createdAt":created})
}
fn loop_status(r: &Value) -> &'static str {
    if s(&r["claimVerdict"]["verdict"]) == "verified" {
        "success"
    } else if ["failed", "cancelled"].contains(&s(&r["status"]))
        || s(&r["claimVerdict"]["verdict"]) == "failed"
    {
        "blocked"
    } else {
        "warning"
    }
}
fn unique(values: Vec<String>) -> Vec<String> {
    let mut out = vec![];
    for v in values {
        if !out.contains(&v) {
            out.push(v)
        }
    }
    out
}
pub(crate) fn readable(path: &str) -> bool {
    if path.is_empty()
        || path.trim().is_empty()
        || path.starts_with(['/', '\\'])
        || path.contains(':')
        || path.ends_with(['.', ' '])
        || path.chars().any(|c| c < ' ')
    {
        return false;
    }
    let path = path.replace('\\', "/").to_lowercase();
    let parts: Vec<_> = path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if parts.iter().any(|p| {
        *p == ".."
            || [
                ".git",
                ".creator",
                ".codex-run",
                "secrets",
                "credentials",
                ".ssh",
                ".aws",
                ".azure",
                ".gnupg",
                ".envrc",
                ".npmrc",
                ".pypirc",
                ".netrc",
                ".git-credentials",
                ".gitconfig",
                ".credentials.json",
            ]
            .contains(p)
    }) {
        return false;
    }
    let private_file = regex::Regex::new(r"^(?:secret|secrets|credentials)(?:\.[^/]+)+$|^id_(?:rsa|ed25519|ecdsa|dsa)(?:_[^./]+)?$|\.tfstate(?:\.backup)?$|\.(?:pem|key|p12|pfx|p8|jks|keystore)$").expect("static pattern");
    for (i, p) in parts.iter().enumerate() {
        if (*p == ".env" || p.starts_with(".env."))
            && !(i == parts.len() - 1
                && [".env.example", ".env.sample", ".env.template"].contains(p))
        {
            return false;
        }
        if private_file.is_match(p) {
            return false;
        }
    }
    ![
        ".codex/auth.json",
        "mobile-bridge/devices.json",
        ".creator-bridge/devices.json",
        ".config/gcloud",
        ".config/gh",
        ".docker/config.json",
        ".kube/config",
        ".terraform.d/credentials.tfrc.json",
    ]
    .iter()
    .any(|v| format!("/{path}/").contains(&format!("/{v}/")))
}
fn sanitize_loop(run: &mut Value) {
    let empty_issues: Vec<bool> = arr(&run["verification"]["runtimeFixPlan"]["issues"])
        .iter()
        .map(|i| arr(&i["candidatePaths"]).is_empty())
        .collect();
    if !arr(&run["changedPaths"]).is_empty()
        && arr(&run["systemChangedPaths"]).is_empty()
        && b(&run["fallbackUsed"])
        && arr(&run["plan"]["writePaths"]).is_empty()
        && s(&run["plan"]["preflight"]["status"]) == "blocked"
        && run["plan"]["preflight"]["acceptedWriteCount"] == 0
    {
        run["systemChangedPaths"] = run["changedPaths"].clone();
        run["changedPaths"] = json!([])
    }
    fn visit(value: &mut Value) {
        if let Some(object) = value.as_object_mut() {
            for (key, nested) in object {
                if [
                    "changedPaths",
                    "systemChangedPaths",
                    "readPaths",
                    "writePaths",
                    "candidateReadPaths",
                    "suggestedWritePaths",
                    "routeTargets",
                    "contractTargets",
                    "targetPaths",
                    "allowedWritePaths",
                    "readBeforeWritePaths",
                    "blockedWritePaths",
                    "candidatePaths",
                ]
                .contains(&key.as_str())
                {
                    if let Some(a) = nested.as_array_mut() {
                        a.retain(|v| readable(s(v)))
                    }
                } else {
                    visit(nested)
                }
            }
        } else if let Some(array) = value.as_array_mut() {
            for v in array {
                visit(v)
            }
        }
    }
    visit(run);
    if let Some(issues) = run
        .pointer_mut("/verification/runtimeFixPlan/issues")
        .and_then(Value::as_array_mut)
    {
        let mut i = 0;
        issues.retain(|issue| {
            let keep =
                empty_issues.get(i) == Some(&true) || !arr(&issue["candidatePaths"]).is_empty();
            i += 1;
            keep
        });
    }
    if let Some(recovery) = run.pointer_mut("/promptContext/coordinationRecovery")
        && recovery.is_object()
    {
        if !readable(s(&recovery["selectedPath"])) {
            recovery["selectedPath"] = Value::Null
        }
        for key in ["changedPaths", "overlappingPaths"] {
            if let Some(paths) = recovery[key].as_array_mut() {
                paths.retain(|p| s(p).encode_utf16().count() <= 260 && readable(s(p)));
                paths.truncate(10)
            }
        }
        if let Some(diffs) = recovery["changedFileDiffs"].as_array_mut() {
            diffs.retain(|f| readable(s(&f["path"])));
            diffs.truncate(5)
        }
    }
    for pointer in [
        "/plan/preflight/files",
        "/plan/preflight/rejectedFiles",
        "/promptContext/omittedInventory",
    ] {
        if let Some(a) = run.pointer_mut(pointer).and_then(Value::as_array_mut) {
            a.retain(|f| readable(s(&f["path"])))
        }
    }
    if let Some(a) = run
        .pointer_mut("/evaluationReport/findings")
        .and_then(Value::as_array_mut)
    {
        for v in a {
            if v.get("path").is_some() && !readable(s(&v["path"])) {
                v.as_object_mut().unwrap().remove("path");
            }
        }
    }
    for pointer in [
        "/finalization/conformance/blockingIssues",
        "/finalization/conformance/warnings",
    ] {
        if let Some(a) = run.pointer_mut(pointer).and_then(Value::as_array_mut) {
            a.retain(|f| readable(s(&f["sourceFile"])))
        }
    }
}
mod messages;
use messages::{
    annotation_prompt, assistant_body, dedupe, messages, projection_messages, provider,
};
