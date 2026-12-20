use crate::{files, fs, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
fn chars(s: &str) -> usize {
    s.encode_utf16().count()
}
pub(super) fn datetime(v: &Value) -> bool {
    static ISO: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$")
            .unwrap()
    });
    v.as_str()
        .is_some_and(|s| ISO.is_match(s) && chrono::DateTime::parse_from_rfc3339(s).is_ok())
}
fn string(
    v: &Value,
    key: &str,
    default: Option<&str>,
    min: usize,
    max: usize,
    trim: bool,
) -> Option<String> {
    let s = if let Some(v) = v.get(key) {
        v.as_str()?
    } else {
        default?
    };
    let s = if trim { s.trim() } else { s };
    (chars(s) >= min && chars(s) <= max).then(|| s.into())
}
pub fn draft(v: &Value) -> Option<Value> {
    if !v.is_object() {
        return None;
    }
    let body = string(v, "body", None, 0, 120000, false)?;
    let model = string(v, "modelId", Some(""), 0, 200, true)?;
    let mode = string(v, "mode", Some("chat"), 1, 64, true)?;
    let revision = string(v, "workspaceRevision", Some(""), 0, 200, true)?;
    let reasoning = match v.get("reasoningEffort") {
        None | Some(Value::Null) => Value::Null,
        Some(_) => json!(string(v, "reasoningEffort", None, 1, 64, true)?),
    };
    let references = v.get("references").cloned().unwrap_or(json!([]));
    let refs = references.as_array()?;
    if refs.len() > 200
        || refs
            .iter()
            .any(|r| r.as_str().is_none_or(|s| chars(s) > 2000))
        || !datetime(&v["updatedAt"])
    {
        return None;
    }
    let mut out = json!({"body":body,"modelId":model,"reasoningEffort":reasoning,"mode":mode,"references":references,"workspaceRevision":revision,"updatedAt":v["updatedAt"]});
    if let Some(ex) = v.get("executionContext") {
        let obj = ex.as_object()?;
        if obj.len() != 2 {
            return None;
        }
        let paths = ex["additionalFolderPaths"].as_array()?;
        if paths.len() > 32
            || paths
                .iter()
                .any(|p| p.as_str().is_none_or(|s| s.is_empty() || chars(s) > 4096))
        {
            return None;
        }
        let env = &ex["environment"];
        if !env.is_null() {
            let e = env.as_object()?;
            match env["kind"].as_str()? {
                "existing-worktree" => {
                    if e.len() != 2 || string(env, "path", None, 1, 4096, false).is_none() {
                        return None;
                    }
                }
                "new-worktree" => {
                    if e.len() != 3
                        || string(env, "branch", None, 1, 256, false).is_none()
                        || string(env, "startPoint", None, 1, 256, false).is_none()
                    {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        out["executionContext"] = ex.clone();
    }
    Some(out)
}
/// Ș6 (28 Nov 2026): saves keep the file within [WRITE_BUDGET] by letting the oldest other drafts
/// go; reads accept up to [READ_LIMIT], so a file an earlier build grew past the budget is still
/// read (and trimmed at its next save) instead of read as empty, which made that save erase every
/// other conversation's words.
const WRITE_BUDGET: usize = 4 * 1024 * 1024;
const READ_LIMIT: u64 = 64 * 1024 * 1024;
fn fit(doc: &mut Value, keep: &str) {
    let size = |v: &Value| fs::json_stringify(v, true).len() + 1;
    let mut total = size(doc);
    if total <= WRITE_BUDGET {
        return;
    }
    let mut oldest = doc["composerDrafts"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(id, _)| id.as_str() != keep)
        .map(|(id, d)| (d["updatedAt"].as_str().unwrap_or("").to_owned(), id.clone(), size(d) + id.len() + 8))
        .collect::<Vec<_>>();
    oldest.sort();
    let mut oldest = oldest.into_iter();
    // The per-draft sizes are an estimate (indentation differs inside the file); the real size is
    // measured again before deciding the file fits.
    while total > WRITE_BUDGET {
        let Some((_, id, bytes)) = oldest.next() else { return };
        doc["composerDrafts"].as_object_mut().unwrap().remove(&id);
        total = total.saturating_sub(bytes);
        if total <= WRITE_BUDGET {
            total = size(doc);
        }
    }
}
fn empty(id: &Value, now: &str) -> Value {
    json!({"schemaVersion":1,"workspaceId":id,"composerDrafts":{},"composerDraftClearedAt":{},"updatedAt":now})
}
fn normalize(v: Value, id: &Value) -> Option<Value> {
    if v["schemaVersion"] != 1
        || v["workspaceId"].as_str()?.trim() != id.as_str()?
        || !datetime(&v["updatedAt"])
    {
        return None;
    }
    let mut drafts = Map::new();
    if let Some(raw) = v.get("composerDrafts") {
        for (k, value) in raw.as_object()? {
            // Ș6 (28 Nov 2026): one entry this build cannot read (a newer build, a hand edit) is
            // left out alone; dropping the whole file let the next save erase every other
            // conversation's words.
            if let Some(d) = draft(value) {
                drafts.insert(k.clone(), d);
            }
        }
    }
    let clears = if let Some(o) = v["composerDraftClearedAt"]
        .as_object()
        .filter(|o| o.values().all(datetime))
    {
        json!(o)
    } else {
        json!({})
    };
    Some(
        json!({"schemaVersion":1,"workspaceId":id,"composerDrafts":drafts,"composerDraftClearedAt":clears,"updatedAt":v["updatedAt"]}),
    )
}
pub fn read(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    read_stored(ctx, m).map(|(doc, _)| doc)
}
/// The project's state and whether a file is there that this build could not read (damaged, past
/// [READ_LIMIT], or another schema): that file is read as empty, and is moved aside before a save
/// writes over it.
fn read_stored(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<(Value, bool)> {
    ctx.root(m)?;
    let path = ctx.metadata_root(m)?.join(".creator/studio-ui-state.json");
    let (value, unreadable) = match std::fs::metadata(&path) {
        Ok(meta) if meta.len() <= READ_LIMIT => match fs::read_json(&path) {
            Ok(v) => {
                let value = normalize(v, &m["id"]);
                let unreadable = value.is_none();
                (value, unreadable)
            }
            Err(e) if e.code == "invalid_json" => (None, true),
            Err(e) => return Err(e),
        },
        Ok(_) => (None, true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (None, false),
        Err(e) => return Err(e.into()),
    };
    Ok((value.unwrap_or(empty(&m["id"], &ctx.timestamp()?)), unreadable))
}
/// Ș6 (28 Nov 2026): a whole file this build could not read used to be written over at the first
/// keystroke in any conversation, so every other conversation's unsent words went with it. Now it
/// is kept beside the new one, as `harness-choices.json` keeps its own.
fn set_aside(path: &std::path::Path) -> ProjectsResult<()> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let name = format!("studio-ui-state.json.corrupt-{}-{}", now.as_millis(), std::process::id());
    std::fs::rename(path, path.with_file_name(name))?;
    Ok(())
}
pub fn handle(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    body: &Value,
) -> ProjectsResult<Value> {
    if method == "PATCH" {
        super::validation::validate(body)?;
    }
    let _guard = files::mutation_lock();
    let (mut doc, unreadable) = read_stored(ctx, m)?;
    if method == "PATCH" {
        let conversation = string(body, "conversationId", None, 1, 200, true).ok_or_else(|| {
            ProjectsError::new(400, "invalid_request", "Invalid Studio UI state update.")
        })?;
        let raw = body.get("composerDraft").ok_or_else(|| {
            ProjectsError::new(400, "invalid_request", "Invalid Studio UI state update.")
        })?;
        let draft = if raw.is_null() {
            None
        } else {
            Some(draft(raw).ok_or_else(|| {
                ProjectsError::new(400, "invalid_request", "Invalid Studio UI state update.")
            })?)
        };
        let now = ctx.timestamp()?;
        let clearing = draft.as_ref().is_none_or(|d| {
            d["body"].as_str().unwrap_or("").trim().is_empty()
                && d["references"].as_array().is_none_or(|a| a.is_empty())
                && d["executionContext"]["environment"].is_null()
                && d["executionContext"]["additionalFolderPaths"]
                    .as_array()
                    .is_none_or(|a| a.is_empty())
        });
        let written = draft
            .as_ref()
            .and_then(|d| d["updatedAt"].as_str())
            .unwrap_or(&now);
        let time = |s: &str| {
            chrono::DateTime::parse_from_rfc3339(s)
                .ok()
                .map(|d| d.timestamp_millis())
        };
        let previous = doc["composerDrafts"][&conversation]["updatedAt"]
            .as_str()
            .and_then(time);
        let cleared = doc["composerDraftClearedAt"][&conversation]
            .as_str()
            .and_then(time);
        let written_time = time(written).unwrap();
        if !previous.is_some_and(|p| written_time < p)
            && !cleared.is_some_and(|c| {
                if clearing {
                    written_time < c
                } else {
                    written_time <= c
                }
            })
        {
            if clearing {
                doc["composerDrafts"]
                    .as_object_mut()
                    .unwrap()
                    .remove(&conversation);
                doc["composerDraftClearedAt"][&conversation] = json!(written);
            } else {
                doc["composerDrafts"][&conversation] = draft.unwrap();
                doc["composerDraftClearedAt"]
                    .as_object_mut()
                    .unwrap()
                    .remove(&conversation);
            }
            bound(&mut doc["composerDrafts"], Some(&conversation), false);
            fit(&mut doc, &conversation);
            bound(&mut doc["composerDraftClearedAt"], None, true);
            doc["updatedAt"] = json!(now);
            ctx.root(m)?;
            let path = ctx.metadata_root(m)?.join(".creator/studio-ui-state.json");
            if unreadable {
                set_aside(&path)?;
            }
            fs::write_json(&path, &doc)?;
        }
    } else if method != "GET" {
        return Err(ProjectsError::new(
            404,
            "route_not_found",
            "Projects route not found.",
        ));
    }
    Ok(json!({"ok":true,"workspaceId":m["id"],"composerDrafts":doc["composerDrafts"]}))
}
/// Delete chat is permanent (Maintainer, 24 Nov 2026): the words typed in a
/// deleted chat and never sent leave the project's file with it. Their clear
/// time is written, so a save of the composer still on its way does not put
/// them back. Returns how many drafts went; a project with no readable state
/// file has none.
pub fn forget(ctx: &ProjectsContext, m: &Value, conversations: &[&str]) -> ProjectsResult<usize> {
    let _guard = files::mutation_lock();
    let path = ctx.metadata_root(m)?.join(".creator/studio-ui-state.json");
    let stored = match std::fs::metadata(&path) {
        Ok(meta) if meta.len() <= READ_LIMIT => fs::read_json(&path).ok().and_then(|v| normalize(v, &m["id"])),
        _ => None,
    };
    let Some(mut doc) = stored else { return Ok(0) };
    let now = ctx.timestamp()?;
    let mut gone = 0;
    for id in conversations {
        if doc["composerDrafts"].as_object_mut().unwrap().remove(*id).is_some() {
            doc["composerDraftClearedAt"][*id] = json!(now);
            gone += 1;
        }
    }
    if gone > 0 {
        bound(&mut doc["composerDraftClearedAt"], None, true);
        doc["updatedAt"] = json!(now);
        fs::write_json(&path, &doc)?;
    }
    Ok(gone)
}
fn bound(v: &mut Value, keep: Option<&str>, clear: bool) {
    let map = v.as_object_mut().unwrap();
    if map.len() <= 250 {
        return;
    }
    let mut ranked = map
        .iter()
        .filter(|(id, _)| Some(id.as_str()) != keep)
        .map(|(id, v)| {
            (
                id.clone(),
                if clear {
                    v.as_str().unwrap_or("").to_owned()
                } else {
                    v["updatedAt"].as_str().unwrap_or("").to_owned()
                },
            )
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|a, b| b.1.cmp(&a.1));
    let allowed = 250 - usize::from(keep.is_some_and(|k| map.contains_key(k)));
    for (id, _) in ranked.into_iter().skip(allowed) {
        map.remove(&id);
    }
}
