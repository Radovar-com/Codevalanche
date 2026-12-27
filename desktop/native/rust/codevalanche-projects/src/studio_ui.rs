use crate::{files, fs, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
#[path = "studio_ui_publication.rs"]
mod publication;
#[path = "studio_ui_reply.rs"]
mod reply;
use reply::{Drafts, Field};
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
    if let Some(unsent) = v.get("unsentMessage") {
        if !unsent.is_object() || fs::json_stringify(unsent, false).len() > MAX_UNSENT_BYTES {
            return None;
        }
        out["unsentMessage"] = unsent.clone();
    }
    // A list this build cannot read costs the files, never the words.
    if let Some(files) = v.get("attachments").and_then(draft_files) {
        out["attachments"] = files;
    }
    if let Some(removed) = v.get("removedAttachments").and_then(removed_files) {
        out["removedAttachments"] = removed;
    }
    Some(out)
}
/// Same bounds as `StudioUiDraftAttachmentSchema` (studioUiStateDocument.ts): both sides must keep or drop the same lists.
const MAX_DRAFT_FILES: usize = 64;
const DRAFT_FILE_ID_UTF16: usize = 200;
const DRAFT_FILE_NAME_UTF16: usize = 1000;
/// The uploaded files of a draft, by id. Their bytes are in the project's attachment store.
fn draft_files(v: &Value) -> Option<Value> {
    let count = |v: &Value| v.as_u64().filter(|n| *n <= 9_007_199_254_740_991);
    let rows = v.as_array().filter(|rows| rows.len() <= MAX_DRAFT_FILES)?;
    rows.iter().map(|row| {
        let mut file = json!({"sizeBytes": count(&row["sizeBytes"])?});
        for (key, max) in [
            ("localId", DRAFT_FILE_ID_UTF16), ("id", DRAFT_FILE_ID_UTF16),
            ("batchId", DRAFT_FILE_ID_UTF16), ("fileName", DRAFT_FILE_NAME_UTF16),
            ("mimeType", DRAFT_FILE_ID_UTF16),
        ] {
            file[key] = json!(string(row, key, None, 1, max, false)?);
        }
        let kind = row["kind"].as_str().filter(|kind| matches!(*kind, "image" | "document"))?;
        file["kind"] = json!(kind);
        if let Some(paste) = row.get("largePaste") {
            file["largePaste"] = json!({"charCount": count(&paste["charCount"])?, "lineCount": count(&paste["lineCount"])?, "byteCount": count(&paste["byteCount"])?});
        }
        Some(file)
    }).collect::<Option<Vec<_>>>().map(Value::from)
}
/// The uploaded files the person took out of the draft's batch, where they still hold a place.
fn removed_files(v: &Value) -> Option<Value> {
    let batch = string(v, "batchId", None, 1, DRAFT_FILE_ID_UTF16, false)?;
    let ids = v["ids"].as_array().filter(|ids| ids.len() <= MAX_DRAFT_FILES)?;
    ids.iter().all(|id| id.as_str().is_some_and(|id| !id.is_empty() && chars(id) <= DRAFT_FILE_ID_UTF16))
        .then(|| json!({"batchId": batch, "ids": ids}))
}
/// What a message needs to be sent again, beside its words: the text as it went out and its files' ids.
const MAX_UNSENT_BYTES: usize = 512 * 1024;
/// A message that did not get through waits beside its conversation's draft, under
/// `<conversation>#unsent:<id>` (agentChatLostFollowUpStorage.ts). It belongs to that conversation:
/// Delete chat takes both.
pub fn conversation_of(key: &str) -> &str {
    key.split_once("#unsent:").or_else(|| key.split_once(EDIT_MARK))
        .map_or(key, |(conversation, _)| conversation)
}
/// The files of saved drafts and of messages that wait for Send again, by id, from a project's
/// `.creator` folder: they do not expire like a file nobody sent. A deleted conversation keeps none,
/// even when a rollback brought its draft back. None when a file cannot be read, so nothing expires.
pub fn unsent_files(creator: &std::path::Path) -> Option<std::collections::HashSet<String>> {
    let load = |name: &str| match std::fs::read(creator.join(name)) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).ok(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(Value::Null),
        Err(_) => None,
    };
    let doc = load("studio-ui-state.json")?;
    let deletions = load("archive-deletions.json")?;
    let deleted: std::collections::HashSet<&str> = deletions.as_array().into_iter().flatten()
        .filter_map(|row| row["conversationId"].as_str()).collect();
    let drafts = doc["composerDrafts"].as_object().into_iter().flatten();
    Some(drafts
        .filter(|(key, _)| !deleted.contains(conversation_of(key)))
        .flat_map(|(_, draft)| [&draft["attachments"], &draft["unsentMessage"]["attachments"]])
        .filter_map(Value::as_array)
        .flatten()
        .filter_map(|file| file["id"].as_str().map(str::to_owned))
        .collect())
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
    let status = 409;
    #[cfg(test)]
    let status = reply::probe::status(status);
    ProjectsError::new(
        status,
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
    expose_edit(&mut doc, None);
    Ok(doc)
}

/// A rollback can restore both draft files. A permanent deletion takes
/// precedence over even a newer timestamp from another window.
fn hide_deleted(
    ctx: &ProjectsContext, m: &Value, doc: &mut Value, target: Option<&str>,
) -> ProjectsResult<bool> {
    let drafts = doc["composerDrafts"].as_object_mut()
        .ok_or_else(|| ProjectsError::new(500, "invalid_json", "invalid_json"))?;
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
        drafts.retain(|key, _| conversation_of(key) != row.id);
        retired |= target.map(conversation_of) == Some(row.id.as_str());
    }
    Ok(retired)
}
/// The project's state and whether a file is there that this build could not read (damaged, past
/// [READ_LIMIT], or another schema): that file is read as empty, and is moved aside before a save
/// writes over it.
fn read_stored(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<(Value, bool)> {
    read_stored_for(ctx, m, None, None)
}

fn read_stored_for(
    ctx: &ProjectsContext, m: &Value, edit: Option<&str>, source: Option<&str>,
) -> ProjectsResult<(Value, bool)> {
    let invalid_edit = || ProjectsError::new(409, "waiting_edit_read_failed", "waiting_edit_read_failed");
    ctx.root(m)?;
    let path = ctx.metadata_root(m)?.join(".creator/studio-ui-state.json");
    let (value, unreadable) = match std::fs::metadata(&path) {
        Ok(meta) if meta.len() <= READ_LIMIT => match fs::read_json(&path) {
            Ok(v) => {
                if let Some(key) = edit {
                    if std::iter::once(key).chain(source).any(|id| {
                        v["composerDrafts"].get(id).is_some_and(|entry| draft(entry).is_none())
                    })
                        || v.get("composerDraftClearedAt").is_some_and(|rows| {
                            !rows.as_object().is_some_and(|map| map.values().all(datetime))
                        })
                    {
                        return Err(invalid_edit());
                    }
                }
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
    if edit.is_some() && unreadable { return Err(invalid_edit()); }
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
        .ok_or_else(|| ProjectsError::new(500, "invalid_json", "invalid_json"))?;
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

// Separate from #unsent: entries, which the UI offers to send again.
const EDIT_MARK: &str = "#queue-edit:";

// The front end addresses the exact reservation. Only the trusted project
// context determines which profile and account own its copy on disk.
fn edit_key(ctx: &ProjectsContext, name: &str) -> ProjectsResult<String> {
    use sha2::{Digest, Sha256};
    let (parent, token) = name.split_once(EDIT_MARK).unwrap_or_default();
    if parent.is_empty() || parent.contains('#') || token.len() != 64
        || !token.bytes().all(|c| c.is_ascii_hexdigit()) || chars(name) > 200 {
        return Err(ProjectsError::new(400, "invalid_request", "Invalid edit key."));
    }
    let mut hash = Sha256::new();
    for field in [ctx.profile_dir.as_os_str().as_encoded_bytes(), ctx.tenant_id.as_bytes(),
        ctx.owner_id.as_bytes(), name.as_bytes()] {
        hash.update((field.len() as u64).to_le_bytes());
        hash.update(field);
    }
    Ok(format!("{parent}{EDIT_MARK}{:x}", hash.finalize()))
}

fn expose_edit(doc: &mut Value, requested: Option<(&str, &str)>) {
    if let Some(rows) = doc["composerDrafts"].as_object_mut() {
        let own = requested.and_then(|(name, stored)| rows.shift_remove(stored).map(|d| (name, d)));
        rows.retain(|key, _| !key.contains(EDIT_MARK));
        if let Some((name, draft)) = own { rows.insert(name.to_owned(), draft); }
    }
    if let Some(clears) = doc.get_mut("composerDraftClearedAt").and_then(Value::as_object_mut) {
        clears.retain(|key, _| !key.contains(EDIT_MARK));
    }
    if let Some(ids) = doc.get_mut("unresolvedDraftChoices").and_then(Value::as_array_mut) {
        ids.retain(|key| !key.as_str().is_some_and(|id| id.contains(EDIT_MARK)));
    }
}

fn invalid_update() -> ProjectsError {
    ProjectsError::new(400, "invalid_request", "Invalid Studio UI state update.")
}

fn draft_changed() -> ProjectsError {
    let status = 409;
    #[cfg(test)]
    let status = reply::probe::status(status);
    ProjectsError::new(status, "studio_composer_draft_conflict", "The conversation draft changed.")
}

struct EditMove<'a> {
    source: String,
    revision: &'a Value,
    old_digest: &'a str,
    new_digest: &'a str,
}

fn edit_move<'a>(
    ctx: &ProjectsContext, destination: &'a str, body: &'a Value,
) -> ProjectsResult<EditMove<'a>> {
    let request = &body["moveWaitingEditFrom"];
    let source = request["conversationId"].as_str().ok_or_else(invalid_update)?;
    let revision = &request["expectedDraftRevision"];
    let (parent, old_digest) = source.split_once(EDIT_MARK).ok_or_else(invalid_update)?;
    let (other, new_digest) = destination.split_once(EDIT_MARK).ok_or_else(invalid_update)?;
    if parent != other || parent.trim() != parent || source == destination
        || !request.as_object().is_some_and(|o| o.len() == 2)
        || !revision.as_str().is_some_and(|s| s.starts_with("draft:"))
        || !body.get("expectedDraftRevision").is_some_and(Value::is_null)
        || body["composerDraft"]["workspaceRevision"].as_str() != Some(new_digest)
    {
        return Err(invalid_update());
    }
    Ok(EditMove { source: edit_key(ctx, source)?, revision, old_digest, new_digest })
}

impl EditMove<'_> {
    // Caller holds the workspace guard. Nothing on disk changes until both keys
    // have been checked and the final document fits the existing publication budget.
    fn apply(&self, doc: &mut Value, side: &Value, destination: &str, requested: &Value) -> ProjectsResult<()> {
        let source = self.source.as_str();
        if side.get("clearedAt").is_some_and(|marks| {
            !marks.is_object() || [source, destination].iter().any(|key| marks.get(*key).is_some_and(|at| !datetime(at)))
        }) {
            return Err(draft_changed());
        }
        if source == destination || !draft_revision(doc, side, destination).is_null()
            || &draft_revision(doc, side, source) != self.revision
        {
            return Err(draft_changed());
        }
        let mut saved = doc["composerDrafts"].get(source).cloned().ok_or_else(draft_changed)?;
        let text = saved["body"].as_str().ok_or_else(draft_changed)?;
        let valid = match saved["mode"].as_str() {
            Some("queue-edit") => !text.trim().is_empty(),
            Some("queue-edit-blank") => text.strip_prefix('=').is_some_and(|s| s.trim().is_empty()),
            _ => false,
        };
        if !valid || saved["workspaceRevision"].as_str() != Some(self.old_digest) {
            return Err(draft_changed());
        }
        // Preserve the saved value, including intentional blank text. A stale
        // reader must not supply a different correction under the same revision.
        let cleared = if millis(&saved["updatedAt"]) > millis(&requested["updatedAt"]) {
            saved["updatedAt"].clone()
        } else {
            requested["updatedAt"].clone()
        };
        saved["workspaceRevision"] = json!(self.new_digest);
        saved["updatedAt"] = requested["updatedAt"].clone();
        if &saved != requested { return Err(draft_changed()); }
        let entries = doc["composerDrafts"].as_object_mut().ok_or_else(draft_changed)?;
        if entries.len() > MAX_DRAFTS { return Err(full()); }
        entries.shift_remove(source);
        entries.insert(destination.to_owned(), saved);
        doc["composerDraftClearedAt"][source] = cleared;
        Ok(())
    }
}

pub fn handle_for_conversation(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    body: &Value,
    read_id: Option<&str>,
) -> ProjectsResult<Value> {
    let name = if method == "PATCH" { body["conversationId"].as_str() } else { read_id };
    let transfer = if body.get("moveWaitingEditFrom").is_some() {
        if method != "PATCH" { return Err(invalid_update()); }
        Some(edit_move(ctx, name.ok_or_else(invalid_update)?, body)?)
    } else { None };
    if let Some(name) = name.filter(|id| id.contains(EDIT_MARK)) {
        let stored = edit_key(ctx, name)?;
        let mut scoped = body.clone();
        if method == "PATCH" { scoped["conversationId"] = json!(stored); }
        let mut reply = handle_stored(ctx, m, method, &scoped, Some(&stored), transfer.as_ref())?;
        if method == "GET" { reply.waiting = Some(reply::Flag); }
        let mut reply = reply.write();
        expose_edit(&mut reply, Some((name, &stored)));
        return Ok(reply);
    }
    let mut reply = handle_stored(ctx, m, method, body, read_id, None)?.write();
    expose_edit(&mut reply, None);
    Ok(reply)
}

fn handle_stored(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    body: &Value,
    read_id: Option<&str>,
    transfer: Option<&EditMove<'_>>,
) -> ProjectsResult<Drafts> {
    if method == "PATCH" {
        super::validation::validate(body)?;
    }
    let _guard = files::MutationGuard::for_drafts(m);
    if method == "PATCH" { publication::recover(&ctx.metadata_root(m)?)?; }
    let edit = read_id.filter(|key| key.contains(EDIT_MARK));
    let (mut doc, unreadable) = read_stored_for(ctx, m, edit, transfer.map(|t| t.source.as_str()))?;
    let side = load_side(ctx, m)?;
    restore_choices(&side, &mut doc);
    let target = body["conversationId"].as_str().map(str::trim);
    let retired = hide_deleted(ctx, m, &mut doc, target)?;
    if method == "PATCH" {
        let invalid = invalid_update;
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
                && d["attachments"].as_array().is_none_or(|a| a.is_empty())
                && d["executionContext"]["environment"].is_null()
                && d["executionContext"]["additionalFolderPaths"]
                    .as_array()
                    .is_none_or(|a| a.is_empty())
        });
        if let Some(transfer) = transfer {
            if retired || clearing { return Err(draft_changed()); }
            let copy = draft.as_ref().ok_or_else(invalid)?;
            if ["attachments", "removedAttachments"].iter().any(|k| raw.get(*k) != copy.get(*k)) {
                return Err(invalid());
            }
            transfer.apply(&mut doc, &side, &conversation, copy)?;
            doc["updatedAt"] = json!(now);
            persist(ctx, m, &doc, &side, unreadable)?;
            let mut response = Drafts::new(m, &doc);
            response.revision = Some(reply::revision(draft_revision(&doc, &side, &conversation)));
            response.moved = Some(reply::Flag);
            return Ok(response);
        }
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
        // A retired edit reservation is never reusable, even by an older
        // writer omitting the precondition or naming the clear itself.
        if edit.is_some() && !clearing && !had_draft && cleared.is_some() {
            return Err(draft_changed());
        }
        if let Some(expected) = body.get("expectedDraftRevision").filter(|_| !retired) {
            let current = draft_revision(&doc, &side, &conversation);
            let already_saved = if clearing {
                !had_draft && cleared == Some(written_time)
            } else {
                doc["composerDrafts"].get(&conversation) == draft.as_ref()
            };
            if already_saved {
                let mut response = Drafts::new(m, &doc);
                response.revision = Some(reply::revision(current));
                return Ok(response);
            }
            // Clearing a conversation that holds no draft loses nothing: there is no text to review.
            // Refusing it asked "open in another window" with nothing saved and nothing unsaved on
            // every quit after a Send (Maintainer, 1.1.78).
            // Words written by a page that saw no draft (no revision yet, or a clear) over a store
            // that holds none overwrite nothing either. Refusing them sent a Send's words on a second
            // round trip after a reload, and a kill in between lost them (probe T03, 1.1.85.2).
            let saw_no_draft = expected.is_null() || expected.as_str().is_some_and(|r| r.starts_with("clear:"));
            // An explicit edit cancellation is a boundary. A recovery that read an
            // empty destination must never write through a subsequent clear.
            let empty_equivalent = !conversation.contains(EDIT_MARK)
                && !had_draft && (clearing || saw_no_draft);
            if &current != expected && !empty_equivalent {
                return Err(draft_changed()
                    .with_details(reply::conflict(current, &doc["composerDrafts"][&conversation])));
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
    let mut response = Drafts::new(m, &doc);
    if let Some(id) = read_id.or_else(|| body["conversationId"].as_str()) {
        response.revision = Some(reply::revision(draft_revision(&doc, &side, id)));
    }
    if method == "GET" {
        let unresolved: Vec<_> = doc["composerDrafts"].as_object().into_iter().flatten()
            .filter(|(id, draft)| legacy_choice_unresolved(&side, &doc, id, draft))
            .map(|(id, _)| id.clone()).collect();
        if !unresolved.is_empty() { response.unresolved = Some(unresolved); }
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
    let unsent: Vec<String> = doc["composerDrafts"].as_object().into_iter().flatten()
        .map(|(key, _)| key)
        .filter(|key| conversation_of(key) != key.as_str() && conversations.contains(&conversation_of(key)))
        .cloned().collect();
    for id in conversations.iter().copied().chain(unsent.iter().map(String::as_str)) {
        if doc["composerDrafts"].as_object_mut().unwrap().remove(id).is_some() {
            gone += 1;
        } else if side_cleared(&side, &doc, id).is_some() {
            continue;
        }
        doc["composerDraftClearedAt"][id] = json!(now);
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
