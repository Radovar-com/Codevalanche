use crate::{fs, ProjectsContext};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

fn bounded_id(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 512)
        .map(str::to_owned)
}
fn iso(v: &Value) -> bool {
    v.as_str()
        .and_then(|s| {
            DateTime::parse_from_rfc3339(s).ok().map(|t| {
                t.with_timezone(&Utc)
                    .to_rfc3339_opts(SecondsFormat::Millis, true)
                    == s
            })
        })
        .unwrap_or(false)
}
fn strings(v: &Value, ids: bool) -> Option<Vec<String>> {
    if v.is_null() {
        return Some(vec![]);
    }
    let values = v.as_array()?;
    if values.len() > 512 {
        return None;
    }
    values
        .iter()
        .map(|v| {
            if ids {
                bounded_id(v)
            } else {
                v.as_str()
                    .filter(|s| s.encode_utf16().count() <= 512)
                    .map(str::to_owned)
            }
        })
        .collect()
}
fn payload_part(v: &Value, kind: &str) -> Option<Value> {
    if v.is_null() {
        return Some(Value::Null);
    }
    if kind == "conversation" {
        return bounded_id(v).map(Value::String);
    }
    if !v.is_object() {
        return None;
    }
    match kind {
        "project" => Some(
            json!({"workspaceId":bounded_id(&v["workspaceId"])? ,"workspaceRoot":v["workspaceRoot"].as_str()?,"label":v["label"].as_str().unwrap_or("")}),
        ),
        "draft" => {
            let body = v["body"].as_str()?;
            if body.encode_utf16().count() > 2_000_000 {
                return None;
            }
            Some(
                json!({"draftId":bounded_id(&v["draftId"]).unwrap_or_default(),"body":body,"updatedAt":if iso(&v["updatedAt"]){v["updatedAt"].as_str().unwrap()}else{""},"modelId":v["modelId"].as_str().unwrap_or(""),"mode":v["mode"].as_str().unwrap_or(""),"attachmentIds":strings(&v["attachmentIds"],true)?,"references":strings(&v["references"],false)?}),
            )
        }
        "run" => Some(
            json!({"runId":bounded_id(&v["runId"])?,"observedStatus":v["observedStatus"].as_str().unwrap_or(""),"correlationId":bounded_id(&v["correlationId"]),"workspaceRoot":v["workspaceRoot"].as_str()?}),
        ),
        _ => None,
    }
}
pub fn normalize_snapshot(v: &Value) -> Value {
    let refusal = if !v.is_object() {
        Some("not_an_object")
    } else if v["schemaVersion"] != 1 {
        Some("unsupported_schema_version")
    } else if !v["revision"]
        .as_f64()
        .is_some_and(|n| n >= 0.0 && n <= 9_007_199_254_740_991.0 && n.fract() == 0.0)
    {
        Some("invalid_revision")
    } else if !iso(&v["savedAt"]) {
        Some("invalid_saved_at")
    } else if bounded_id(&v["writerId"]).is_none() {
        Some("invalid_writer_id")
    } else {
        None
    };
    if let Some(reason) = refusal {
        return json!({"ok":false,"reason":reason});
    }
    let mut degraded = vec![];
    let mut part = |field: &str, kind: &str| match payload_part(&v[field], kind) {
        Some(value) => value,
        None => {
            degraded.push(format!("{field}_unreadable"));
            Value::Null
        }
    };
    let project = part("project", "project");
    let conversation = part("conversationId", "conversation");
    // The public degradation name differs from the snapshot field name.
    let draft = part("draft", "draft");
    let run = part("run", "run");
    for item in &mut degraded {
        if item == "conversationId_unreadable" {
            *item = "conversation_unreadable".into()
        }
    }
    let snapshot = json!({"schemaVersion":1,"revision":v["revision"],"savedAt":v["savedAt"],"writerId":bounded_id(&v["writerId"]).unwrap(),"tenantId":bounded_id(&v["tenantId"]),"project":project,"conversationId":conversation,"draft":draft,"run":run});
    json!({"ok":true,"snapshot":snapshot,"degraded":degraded})
}

pub fn canonical_json(value: &Value) -> String {
    fn index(s: &str) -> Option<u32> {
        let n = s.parse::<u32>().ok()?;
        if n != u32::MAX && n.to_string() == s {
            Some(n)
        } else {
            None
        }
    }
    fn ordered(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let mut keys = map.keys().collect::<Vec<_>>();
                keys.sort_by(|a, b| match (index(a), index(b)) {
                    (Some(x), Some(y)) => x.cmp(&y),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    _ => a.encode_utf16().cmp(b.encode_utf16()),
                });
                let mut next = serde_json::Map::new();
                for key in keys {
                    next.insert(key.clone(), ordered(&map[key]));
                }
                Value::Object(next)
            }
            Value::Array(values) => Value::Array(values.iter().map(ordered).collect()),
            _ => value.clone(),
        }
    }
    crate::fs::json_stringify(&ordered(value), false)
}
const FORGOTTEN: &str = "forgotten-chats.json";
/// What the windows of this process did to a session folder: whether a save landed, and who tried one.
#[derive(Default)]
struct SavesHere {
    landed: bool,
    tried: std::collections::BTreeSet<String>,
}
/// The session folders of this process. The studio's windows close with the
/// process, so a record from before it has no live writer.
static SAVED_HERE: std::sync::Mutex<std::collections::BTreeMap<PathBuf, SavesHere>> = std::sync::Mutex::new(std::collections::BTreeMap::new());
fn saves_here(directory: &Path, read: impl FnOnce(&mut SavesHere) -> bool) -> bool {
    let mut folders = SAVED_HERE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    read(folders.entry(directory.to_owned()).or_default())
}
fn writer(snapshot: &Value) -> String {
    snapshot["writerId"].as_str().map(str::trim).unwrap_or_default().to_owned()
}
/// The project and the chat a snapshot was taken in.
fn chat_of(snapshot: &Value) -> (String, String) {
    let id = |v: &Value| v.as_str().map(str::trim).unwrap_or("").to_owned();
    (id(&snapshot["project"]["workspaceId"]), id(&snapshot["conversationId"]))
}
fn envelope(snapshot: &Value) -> Value {
    json!({"v":1,"checksum":format!("{:x}",Sha256::digest(canonical_json(snapshot).as_bytes())),"snapshot":snapshot})
}
fn generation(path: &Path) -> Result<(Value, Value), &'static str> {
    let bytes = std::fs::read(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "missing"
        } else {
            "unreadable"
        }
    })?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| "unreadable")?;
    if !v.is_object() || v["v"] != 1 || !v["checksum"].is_string() {
        return Err("unreadable");
    }
    if envelope(&v["snapshot"])["checksum"] != v["checksum"] {
        return Err("checksum_mismatch");
    }
    let decoded = normalize_snapshot(&v["snapshot"]);
    if decoded["ok"] != true {
        return Err("refused");
    }
    Ok((decoded["snapshot"].clone(), decoded["degraded"].clone()))
}
pub struct RecoveryStore {
    directory: PathBuf,
    tenant_id: String,
}
impl RecoveryStore {
    pub fn new(ctx: &ProjectsContext) -> Self {
        Self {
            directory: ctx.profile_dir.join("session-recovery/session"),
            tenant_id: ctx.tenant_id.clone(),
        }
    }
    pub fn directory(&self) -> &Path {
        &self.directory
    }
    fn belongs(&self, v: &Value) -> bool {
        v["tenantId"].as_str().unwrap_or("local-dev") == self.tenant_id
    }
    fn scoped_generation(&self, path: &Path) -> Result<(Value, Value), &'static str> {
        let result = generation(path)?;
        if !self.belongs(&result.0) {
            return Err("missing");
        }
        Ok(result)
    }
    pub fn load(&self) -> Value {
        let current = self.scoped_generation(&self.directory.join("current.json"));
        if let Ok((snapshot, degraded)) = current {
            return json!({"state":"loaded","source":"current","snapshot":snapshot,"degraded":degraded});
        }
        let reason = current.unwrap_err();
        let previous = self.scoped_generation(&self.directory.join("previous.json"));
        if let Ok((snapshot, degraded)) = previous {
            return json!({"state":"recovered","source":"previous","snapshot":snapshot,"degraded":degraded,"reason":format!("current_{reason}")});
        }
        let previous_reason = previous.unwrap_err();
        if reason == "missing" && previous_reason == "missing" {
            return json!({"state":"empty"});
        }
        json!({"state":"corrupt","reason":format!("current_{reason}"),"previousReason":format!("previous_{previous_reason}")})
    }
    pub fn save(&self, input: &Value) -> Value {
        self.save_claiming(input, &Value::Null)
    }
    /// A record another window wrote is replaced only by a save that names it:
    /// `take_over` is the writer and revision its window was shown. A higher
    /// revision alone never is a claim, because the counters of two windows do
    /// not order each other, and a delayed or repeated save can be ahead.
    pub fn save_claiming(&self, input: &Value, take_over: &Value) -> Value {
        let mut snapshot = input.clone();
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("tenantId".into(), json!(self.tenant_id));
        }
        let decoded = normalize_snapshot(&snapshot);
        if decoded["ok"] != true {
            return json!({"state":"failed","reason":decoded["reason"]});
        }
        // A deleted chat's words do not come back with a save still on its way.
        if self.forgotten().contains(&chat_of(&snapshot)) {
            snapshot["draft"] = Value::Null;
            snapshot["conversationId"] = Value::Null;
        }
        // Store.save validates the normalized shape but keeps the supplied payload,
        // matching the existing direct-store contract; the route normalizes first.
        let operation = (|| -> crate::ProjectsResult<Value> {
            let _guard = super::lock::acquire(
                &self.directory.join(".session.lock"),
                "codevalanche_session_snapshot_lock_held",
            )?;
            // With the newest record lost, the one before it is what the person was
            // shown, so it is guarded the same way.
            if let Ok((stored, _)) = generation(&self.directory.join("current.json"))
                .or_else(|_| generation(&self.directory.join("previous.json")))
            {
                let held = stored["revision"].as_f64();
                let same_writer = stored["writerId"] == snapshot["writerId"];
                let claimed = take_over["writerId"] == stored["writerId"]
                    && take_over["revision"].as_f64() == held;
                if self.belongs(&stored)
                    && (held >= snapshot["revision"].as_f64() || !(same_writer || claimed))
                {
                    if same_writer {
                        return Ok(json!({"state":"stale","stored":stored}));
                    }
                    let earlier_run = saves_here(&self.directory, |here| !here.landed && !here.tried.contains(&writer(&stored)));
                    return Ok(json!({"state":"conflict","stored":stored,"earlierRun":earlier_run}));
                }
                fs::write_json(&self.directory.join("previous.json"), &envelope(&stored))?;
            }
            // Before the write: one that fails halfway may still have landed. If it did not, the
            // record stays the earlier run's.
            saves_here(&self.directory, |here| here.tried.insert(writer(&snapshot)));
            fs::write_json(&self.directory.join("current.json"), &envelope(&snapshot))?;
            saves_here(&self.directory, |here| std::mem::replace(&mut here.landed, true));
            Ok(
                json!({"state":"saved","revision":snapshot["revision"],"savedAt":snapshot["savedAt"]}),
            )
        })();
        operation.unwrap_or_else(|error| json!({"state":"failed","reason":error.message}))
    }
    /// Delete chat is permanent (Maintainer, 24 Nov 2026, drum-25): the words
    /// typed in a deleted chat and never sent also leave the session the app
    /// keeps to reopen where the person was (`current.json`, `previous.json`).
    /// Each generation of that chat loses its draft and its chat, and keeps its
    /// revision, project and run. The pair is remembered (the last 250), so a
    /// save still on its way does not bring the words back. Returns how many
    /// generations were rewritten.
    pub fn forget(&self, chats: &[(&str, &str)]) -> usize {
        let operation = (|| -> crate::ProjectsResult<usize> {
            let _guard = super::lock::acquire(
                &self.directory.join(".session.lock"),
                "codevalanche_session_snapshot_lock_held",
            )?;
            let before = self.forgotten();
            let mut list = before.clone();
            for (project, chat) in chats {
                let pair = (project.to_string(), chat.to_string());
                if !list.contains(&pair) { list.push(pair) }
            }
            let keep = list.len().saturating_sub(250);
            list.drain(..keep);
            if list != before {
                std::fs::create_dir_all(&self.directory).map_err(|e| crate::ProjectsError::new(500, "codevalanche_session_snapshot_write_failed", e.to_string()))?;
                fs::write_json(&self.directory.join(FORGOTTEN), &json!(list))?;
            }
            let mut rewritten = 0;
            for file in ["current.json", "previous.json"] {
                let path = self.directory.join(file);
                let Ok((mut stored, _)) = generation(&path) else { continue };
                let (project, chat) = chat_of(&stored);
                if !chats.iter().any(|(p, c)| *p == project && *c == chat) { continue }
                stored["draft"] = Value::Null;
                stored["conversationId"] = Value::Null;
                fs::write_json(&path, &envelope(&stored))?;
                rewritten += 1;
            }
            Ok(rewritten)
        })();
        operation.unwrap_or(0)
    }
    fn forgotten(&self) -> Vec<(String, String)> {
        std::fs::read(self.directory.join(FORGOTTEN))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }
    pub fn clear(&self) {
        for file in ["current.json", "previous.json"] {
            let _ = std::fs::remove_file(self.directory.join(file));
        }
    }
}
