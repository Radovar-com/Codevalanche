use crate::{files, fs, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
#[path = "studio_ui_publication.rs"]
mod publication;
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
    // Plan fundație A3 (3 Dec 2026): "Automatic" is the `modelChoice` form the Studio already
    // writes (`StudioUiAutomaticComposerDraftSchema`). It used to be dropped here, so after a
    // restart the composer came back on an empty exact model. One form or the other, never both.
    let choice = match v.get("modelChoice") {
        None => None,
        Some(c) if v.get("modelId").is_none() => Some(codevalanche_settings_domain::decode_agent_default_choice(c)?),
        Some(_) => return None,
    };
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
    if let (Some(choice), Some(fields)) = (choice, out.as_object_mut()) {
        fields.remove("modelId");
        fields.insert("modelChoice".into(), choice);
    }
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
/// Plan fundație A2 (3 Dec 2026): a save that would carry the file past [WRITE_BUDGET], or add a
/// draft past [MAX_DRAFTS], is refused whole before anything is written. Letting the oldest other
/// drafts go to make room (Ș6, 28 Nov) only moved the loss to another conversation. Reads accept up
/// to [READ_LIMIT], so a file an earlier build grew past the budget is still read whole; it may
/// shrink, never grow.
const WRITE_BUDGET: usize = 4 * 1024 * 1024;
const READ_LIMIT: u64 = 64 * 1024 * 1024;
const MAX_DRAFTS: usize = 250;
fn size(doc: &Value) -> usize {
    fs::json_stringify(doc, true).len() + 1
}
fn full() -> ProjectsError {
    ProjectsError::new(
        409,
        "studio_composer_drafts_full",
        "studio_composer_drafts_full",
    )
}
fn empty(id: &Value, now: &str) -> Value {
    json!({"schemaVersion":1,"workspaceId":id,"composerDrafts":{},"composerDraftClearedAt":{},"updatedAt":now})
}
fn normalize(v: Value, id: &Value) -> Option<Value> {
    if !fs::readable_schema(&v, 1)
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
    let (mut doc, _) = read_stored(ctx, m)?;
    restore_choices(&load_side(ctx, m)?, &mut doc);
    hide_deleted(ctx, m, &mut doc, None)?;
    Ok(doc)
}

/// A rollback can restore both draft files. A permanent deletion takes
/// precedence over even a newer timestamp from another window.
fn hide_deleted(
    ctx: &ProjectsContext, m: &Value, doc: &mut Value, target: Option<&str>,
) -> ProjectsResult<bool> {
    let drafts = doc["composerDrafts"].as_object_mut()
        .ok_or_else(|| ProjectsError::new(500, "invalid_json", "Unreadable draft recovery state."))?;
    if target.is_none() && drafts.is_empty() { return Ok(false); }
    let file = ctx.metadata_root(m)?.join(".creator/archive-deletions.json");
    if !file.try_exists()? { return Ok(false); }
    #[derive(serde::Deserialize)]
    struct Row {
        #[serde(rename = "conversationId")]
        id: String,
    }
    let rows: Vec<Row> = serde_json::from_slice(&fs::read_verified(&file)?)?;
    let mut retired = false;
    for row in rows {
        drafts.remove(&row.id);
        retired |= target == Some(row.id.as_str());
    }
    Ok(retired)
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
    let doc = value.unwrap_or(empty(&m["id"], &ctx.timestamp()?));
    Ok((doc, unreadable))
}
/// .27 preserves neither Automatic choices nor all deletion timestamps.
/// An unchanged draft recovers its choice, while a newer unbound edit needs
/// evidence from the same conversation. Clear guards survive either version.
const CHOICES: &str = ".creator/studio-ui-choices.json";
fn load_side(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    let Some(text) = publication::side(&ctx.metadata_root(m)?)? else { return Ok(json!({})) };
    let side: Value = serde_json::from_str(&text)
        .ok().filter(Value::is_object)
        .ok_or_else(|| ProjectsError::new(500, "invalid_json", "Unreadable draft recovery state."))?;
    // The first format was a flat map from conversation to choice.
    Ok(if side.get("choices").is_none() && side.get("clearedAt").is_none() {
        json!({"choices":side})
    } else { side })
}
fn millis(value: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value.as_str()?).ok().map(|d| d.timestamp_millis())
}
/// The latest clear of `conversation`, from the drafts file or beside it.
fn side_cleared(side: &Value, doc: &Value, conversation: &str) -> Option<i64> {
    millis(&side["clearedAt"][conversation]).max(millis(&doc["composerDraftClearedAt"][conversation]))
}
fn restore_choices(side: &Value, doc: &mut Value) {
    let marks = doc["composerDraftClearedAt"].clone();
    let Some(drafts) = doc["composerDrafts"].as_object_mut() else { return };
    // A save .27 let through over a clear it no longer knew of does not bring the words back.
    drafts.retain(|id, d| !millis(&side["clearedAt"][id.as_str()]).is_some_and(|c| millis(&d["updatedAt"]).is_none_or(|t| t <= c)));
    for (id, d) in drafts.iter_mut() {
        let kept = &side["choices"][id.as_str()];
        let (Some(chosen_at), Some(at)) = (millis(&kept["updatedAt"]), millis(&d["updatedAt"])) else { continue };
        let cleared_between = millis(&marks[id.as_str()]).is_some_and(|c| c >= chosen_at);
        if d.get("modelChoice").is_some() || d["modelId"] != "" || at != chosen_at || cleared_between {
            continue;
        }
        if let (Some(choice), Some(fields)) = (codevalanche_settings_domain::decode_agent_default_choice(&kept["modelChoice"]), d.as_object_mut()) {
            fields.remove("modelId");
            fields.insert("modelChoice".into(), choice);
        }
    }
}
/// A .27 rewrite discards unknown fields and old clear marks. Keep every
/// accepted deletion until the project is removed. Physical bytes bound both
/// files together; removing a guard to accept a write can resurrect old text.
fn recovery_state(side: &Value, doc: &Value) -> Value {
    let choices: Map<String, Value> = doc["composerDrafts"].as_object().into_iter().flatten()
        .filter_map(|(id, draft)| {
            let value = if let Some(choice) = draft.get("modelChoice") {
                json!({"updatedAt": draft["updatedAt"], "modelChoice": choice})
            } else if legacy_choice_unresolved(side, doc, id, draft) {
                side["choices"][id].clone()
            } else {
                return None;
            };
            Some((id.clone(), value))
        })
        .collect();
    let mut marks = side["clearedAt"].as_object().cloned().unwrap_or_default();
    for (id, at) in doc["composerDraftClearedAt"].as_object().into_iter().flatten() {
        if millis(at) > marks.get(id).and_then(millis) {
            marks.insert(id.clone(), at.clone());
        }
    }
    if choices.is_empty() && marks.is_empty() { Value::Null } else { json!({"choices":choices,"clearedAt":marks}) }
}

/// .27 wrote exactly the same empty model and new timestamp for a text edit
/// and for selecting a different Automatic connection. Only a choice from
/// this conversation can distinguish the two.
fn legacy_choice_unresolved(side: &Value, doc: &Value, id: &str, draft: &Value) -> bool {
    let Some(chosen_at) = millis(&side["choices"][id]["updatedAt"]) else { return false };
    draft.get("modelChoice").is_none() && draft["modelId"] == ""
        && millis(&draft["updatedAt"]).is_some_and(|at| at > chosen_at)
        && side_cleared(side, doc, id).is_none_or(|at| at < chosen_at)
}

fn file_size(path: &std::path::Path) -> ProjectsResult<u64> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(meta.len()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(error) => Err(error.into()),
    }
}

fn persist(ctx: &ProjectsContext, m: &Value, doc: &Value, side: &Value, unreadable: bool) -> ProjectsResult<()> {
    let root = ctx.metadata_root(m)?;
    let path = root.join(".creator/studio-ui-state.json");
    let side_path = root.join(CHOICES);
    let prior_main = file_size(&path)?;
    let prior_side = file_size(&side_path)?;
    let next_side = recovery_state(side, doc);
    let new_main = size(doc) as u64;
    let new_side = if next_side.is_null() { 0 } else { size(&next_side) as u64 };
    let cap = WRITE_BUDGET as u64;
    if (new_main > cap && new_main > prior_main)
        || (new_main + new_side > cap && new_main + new_side > prior_main + prior_side) {
        return Err(full());
    }
    publication::publish(&root, doc, &next_side, unreadable)
}
/// Ș6 (28 Nov 2026): a whole file this build could not read used to be written over at the first
/// keystroke in any conversation, so every other conversation's unsent words went with it. Now it
/// is kept beside the new one, as `harness-choices.json` keeps its own.
fn set_aside(path: &std::path::Path) -> ProjectsResult<()> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let name = format!("studio-ui-state.json.corrupt-{}-{}", now.as_millis(), std::process::id());
    codevalanche_fs_journal::atomic::move_entry(path, &path.with_file_name(name))?;
    Ok(())
}
fn draft_revision(doc: &Value, side: &Value, id: &str) -> Value {
    use sha2::{Digest, Sha256};
    if let Some(draft) = doc["composerDrafts"].get(id) {
        return json!(format!("draft:{:x}", Sha256::digest(draft.to_string().as_bytes())));
    }
    json!(side_cleared(side, doc, id).map(|at| format!("clear:{at}")))
}

pub fn handle(ctx: &ProjectsContext, m: &Value, method: &str, body: &Value) -> ProjectsResult<Value> {
    handle_for_conversation(ctx, m, method, body, None)
}

pub fn handle_for_conversation(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    body: &Value,
    read_id: Option<&str>,
) -> ProjectsResult<Value> {
    if method == "PATCH" {
        super::validation::validate(body)?;
    }
    let _guard = files::MutationGuard::for_drafts(m);
    if method == "PATCH" { publication::recover(&ctx.metadata_root(m)?)?; }
    let (mut doc, unreadable) = read_stored(ctx, m)?;
    let side = load_side(ctx, m)?;
    restore_choices(&side, &mut doc);
    let target = body["conversationId"].as_str().map(str::trim);
    let retired = hide_deleted(ctx, m, &mut doc, target)?;
    if method == "PATCH" {
        let invalid = || ProjectsError::new(400, "invalid_request", "Invalid Studio UI state update.");
        let conversation = string(body, "conversationId", None, 1, 200, true).ok_or_else(invalid)?;
        let raw = body.get("composerDraft").ok_or_else(invalid)?;
        let draft = if raw.is_null() {
            None
        } else {
            Some(draft(raw).ok_or_else(invalid)?)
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
            .unwrap_or(&now)
            .to_owned();
        let written = written.as_str();
        let time = |s: &str| {
            chrono::DateTime::parse_from_rfc3339(s)
                .ok()
                .map(|d| d.timestamp_millis())
        };
        let previous = doc["composerDrafts"][&conversation]["updatedAt"]
            .as_str()
            .and_then(time);
        let cleared = side_cleared(&side, &doc, &conversation);
        let written_time = time(written).ok_or_else(invalid)?;
        let had_draft = doc["composerDrafts"].get(&conversation).is_some();
        let same_time = previous == Some(written_time);
        if let Some(expected) = body.get("expectedDraftRevision").filter(|_| !retired) {
            let current = draft_revision(&doc, &side, &conversation);
            let already_saved = if clearing {
                !had_draft && cleared == Some(written_time)
            } else {
                doc["composerDrafts"].get(&conversation) == draft.as_ref()
            };
            if already_saved {
                return Ok(json!({"ok":true,"workspaceId":m["id"],"composerDrafts":doc["composerDrafts"],"draftRevision":current}));
            }
            // Clearing a conversation that holds no draft loses nothing: there is no text to review.
            // Refusing it asked "open in another window" with nothing saved and nothing unsaved on
            // every quit after a Send (Maintainer, 1.1.78).
            // Words written by a page that saw no draft (no revision yet, or a clear) over a store
            // that holds none overwrite nothing either. Refusing them sent a Send's words on a second
            // round trip after a reload, and a kill in between lost them (probe T03, 1.1.85.2).
            let saw_no_draft = expected.is_null() || expected.as_str().is_some_and(|r| r.starts_with("clear:"));
            if &current != expected && !(clearing && !had_draft) && !(saw_no_draft && !had_draft) {
                return Err(ProjectsError::new(409, "studio_composer_draft_conflict", "The conversation draft changed.")
                    .with_details(json!({"draftRevision": current, "currentDraft": doc["composerDrafts"][&conversation]})));
            }
        }
        let conflicting_edit = !clearing && same_time && draft.as_ref() != doc["composerDrafts"].get(&conversation);
        if !retired && !conflicting_edit && !previous.is_some_and(|p| written_time < p)
            && !cleared.is_some_and(|c| {
                if clearing {
                    written_time < c
                } else {
                    written_time <= c
                }
            })
        {
            if clearing {
                if let Some(drafts) = doc["composerDrafts"].as_object_mut() {
                    drafts.remove(&conversation);
                }
                doc["composerDraftClearedAt"][&conversation] = json!(written);
            } else if let Some(draft) = draft {
                doc["composerDrafts"][&conversation] = draft;
                if let Some(cleared) = doc["composerDraftClearedAt"].as_object_mut() {
                    cleared.remove(&conversation);
                }
            }
            if !clearing && !had_draft && doc["composerDrafts"].as_object().is_some_and(|m| m.len() > MAX_DRAFTS) {
                return Err(full());
            }
            doc["updatedAt"] = json!(now);
            persist(ctx, m, &doc, &side, unreadable)?;
        }
    } else if method != "GET" {
        return Err(ProjectsError::new(
            404,
            "route_not_found",
            "Projects route not found.",
        ));
    }
    let mut response = json!({"ok":true,"workspaceId":m["id"],"composerDrafts":doc["composerDrafts"]});
    if let Some(id) = read_id.or_else(|| body["conversationId"].as_str()) {
        response["draftRevision"] = draft_revision(&doc, &side, id);
    }
    if method == "GET" {
        let unresolved: Vec<_> = doc["composerDrafts"].as_object().into_iter().flatten()
            .filter(|(id, draft)| legacy_choice_unresolved(&side, &doc, id, draft))
            .map(|(id, _)| id).collect();
        if !unresolved.is_empty() { response["unresolvedDraftChoices"] = json!(unresolved); }
    }
    Ok(response)
}
/// Delete chat is permanent (Maintainer, 24 Nov 2026): the words typed in a
/// deleted chat and never sent leave the project's file with it. Their clear
/// time is written, so a save of the composer still on its way does not put
/// them back. Returns how many drafts went; a project with no readable state
/// file has none.
pub fn forget(ctx: &ProjectsContext, m: &Value, conversations: &[&str]) -> ProjectsResult<usize> {
    let _guard = files::MutationGuard::for_drafts(m);
    publication::recover(&ctx.metadata_root(m)?)?;
    let (mut doc, unreadable) = read_stored(ctx, m)?;
    let side = load_side(ctx, m)?;
    let now = ctx.timestamp()?;
    let mut gone = 0;
    let mut changed = false;
    for id in conversations {
        if doc["composerDrafts"].as_object_mut().unwrap().remove(*id).is_some() {
            gone += 1;
        } else if side_cleared(&side, &doc, id).is_some() {
            continue;
        }
        doc["composerDraftClearedAt"][*id] = json!(now);
        changed = true;
    }
    if changed {
        // Count and remove the actual stored rows first. A clear marker
        // may already hide their text from the normal read projection.
        restore_choices(&side, &mut doc);
        doc["updatedAt"] = json!(now);
        persist(ctx, m, &doc, &side, unreadable)?;
    }
    Ok(gone)
}
