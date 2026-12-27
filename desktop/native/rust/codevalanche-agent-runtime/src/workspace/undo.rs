//! Operation selections stay bound to their exact history revision and post-state.
use codevalanche_projects::{ProjectsContext,ProjectsError,ProjectsResult,files,fs,snapshots,http::NativeResponse};
use serde_json::{json,Value,Map};
use std::collections::{BTreeMap,BTreeSet};
use super::queue;
#[cfg(test)]
thread_local! { pub(super) static HISTORY_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }
const HISTORY:&str=".creator/operation-history.json";
pub(crate) fn history(ctx:&ProjectsContext,m:&Value)->ProjectsResult<Value>{Ok(read(ctx,m)?.0)}
/// 1.1.70 Astra #1: what a writer starts from. A damaged file is never
/// overwritten as it was found: it is copied aside first, and the entries that
/// still validate are kept instead of the whole history being dropped.
pub(super) fn history_for_write(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<(Value, Option<Vec<u8>>, bool)> {
    let (value, original, clean) = read(ctx,m)?;
    if let Some(bytes) = original.as_ref().filter(|_| !clean) {
        let root=ctx.metadata_root(m)?;let stamp=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d|d.as_millis()).unwrap_or(0);
        let aside=fs::checked_path(&root,&format!(".creator/operation-history.corrupt-{stamp}.json"),true)?;
        if !aside.exists(){codevalanche_fs_journal::atomic::replace_file(&aside,bytes).map_err(std::io::Error::other)?;}
    }
    Ok((value, original, clean))
}
/// Return the exact source for the pre-publication check, independently of
/// whether the reader recovered a damaged file.
fn read(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<(Value, Option<Vec<u8>>, bool)>{
    let root=ctx.metadata_root(m)?;let path=fs::checked_path(&root,HISTORY,false)?;
    let mut history = json!({"version":1,"entries":[]});
    #[cfg(test)]
    HISTORY_READS.with(|n| n.set(n.get() + 1));
    let bytes = match std::fs::read(path) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((history, None, true)),
        Err(e) => return Err(e.into()),
    };
    let (mut entries, truncated) = match serde_json::from_slice::<Value>(&bytes) {
        Ok(mut raw) if raw.as_object().is_some_and(|o| o.len() == 2)
            && raw["version"] == 1 && raw["entries"].is_array() => (raw["entries"].take(), false),
        Ok(_) => return Ok((history, Some(bytes), false)),
        Err(_) => (Value::Array(complete_entries(&bytes)), true),
    };
    let all = entries.as_array_mut().unwrap();
    let count = all.len();
    all.retain(entry_valid);
    let damaged = truncated || count != all.len();
    // Keep the canonical envelope even for files written with reversed keys.
    history["entries"] = entries;
    Ok((history, Some(bytes), !damaged))
}
/// 1.1.70.4 Astra #1 (rest): a file cut short (a crash mid-write, a full
/// disk) still holds its complete entries; they are read one by one up to the
/// first one that is cut, instead of the whole history being unreadable.
fn complete_entries(bytes:&[u8])->Vec<Value>{
    let text=String::from_utf8_lossy(bytes);let Some(key)=text.find("\"entries\"")else{return vec![]};
    let Some(open)=text[key..].find('[').map(|at|key+at+1)else{return vec![]};
    let raw=text.as_bytes();let mut at=open;let mut out=vec![];
    loop{
        while at<raw.len()&&(raw[at].is_ascii_whitespace()||raw[at]==b','){at+=1;}
        if at>=raw.len()||raw[at]==b']'{break;}
        let mut values=serde_json::Deserializer::from_slice(&raw[at..]).into_iter::<Value>();
        match values.next(){Some(Ok(value))=>{at+=values.byte_offset();out.push(value);}_=>break}
    }
    out
}
pub(crate) fn entry_valid(e:&Value)->bool{
        let Some(o)=e.as_object()else{return false};let allowed=["id","operationRunId","workspaceId","operationKind","path","status","reason","inverseOperations","postOperationState","undoConsumedAt","createdAt"];
        if o.keys().any(|k|!allowed.contains(&k.as_str()))||["id","operationRunId","workspaceId","operationKind","path","reason","createdAt"].iter().any(|k|e[*k].as_str().is_none_or(str::is_empty))||!["applied","rejected"].contains(&e["status"].as_str().unwrap_or(""))||e["inverseOperations"].as_array().is_none_or(|a|a.iter().any(|v|v.as_object().is_none_or(|o|o.len()!=3||!o.contains_key("content"))||v["kind"]!="RestoreFile"||v["path"].as_str().is_none_or(str::is_empty)||!(v["content"].is_null()||v["content"].is_string())))||e.get("undoConsumedAt").is_some_and(|v|v.as_str().is_none_or(str::is_empty)){return false;}
        e.get("postOperationState").is_none_or(|v|v.as_array().is_some_and(|a|!a.is_empty()&&a.iter().all(|x|x.as_object().is_some_and(|o|o.len()==2)&&x["path"].as_str().is_some_and(|s|!s.is_empty())&&x["contentSha256"].as_str().is_some_and(|s|s=="absent"||s.len()==64&&s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))))))
}
pub fn matches_run(run: &str, operation: &str) -> bool {
    operation == run || operation.strip_prefix("external_") == Some(run)
        || operation.strip_prefix("automation_external_") == Some(run)
}
fn inverse<'a>(entries: &[&'a Value]) -> Vec<&'a Value> {
    let mut values = Vec::new();
    let mut keys = BTreeMap::new();
    for operation in entries.iter().flat_map(|e| e["inverseOperations"].as_array().unwrap()) {
        let key = (operation["kind"].as_str(), operation["path"].as_str(), operation["content"].as_str());
        if let Some(at) = keys.get(&key) {
            values[*at] = operation;
        } else {
            keys.insert(key, values.len());
            values.push(operation);
        }
    }
    values.sort_by(|a, b| codevalanche_projects::recovery::locale_compare(
        a["path"].as_str().unwrap(), b["path"].as_str().unwrap(),
    ));
    values
}
fn affected<'a>(entries: &[&'a Value]) -> Vec<&'a str> {
    entries.iter().flat_map(|e| e["inverseOperations"].as_array().unwrap())
        .filter_map(|v| v["path"].as_str()).collect::<BTreeSet<_>>().into_iter().collect()
}
pub fn selection_revision(entries: &[Value]) -> String {
    revision(entries.iter())
}
fn revision<'a>(entries: impl Iterator<Item = &'a Value>) -> String {
    let values = entries.map(|e| {
        let mut o = Map::new();
        for k in ["id","operationRunId","workspaceId","operationKind","path","status","reason","inverseOperations","postOperationState","createdAt"] {
            if let Some(v) = e.get(k) {
                o.insert(k.into(), v.clone());
            }
        }
        Value::Object(o)
    }).collect();
    queue::hash(&Value::Array(values))
}
fn groups<'a>(raw: &'a Value, m: &Value, scope: Option<&str>) -> Vec<Vec<&'a Value>> {
    // Index by run, but keep first appearance for ties and file order for revisions.
    let mut positions = BTreeMap::new();
    let mut groups: Vec<Vec<&Value>> = Vec::new();
    for entry in raw["entries"].as_array().unwrap() {
        let run = entry["operationRunId"].as_str().unwrap_or_default();
        if scope.is_some_and(|r| !matches_run(r, run))
            || entry["workspaceId"] != m["id"] || entry["status"] != "applied"
            || (entry["inverseOperations"].as_array().unwrap().is_empty()
                && entry["operationKind"] != "NativeUndoUnavailable")
        {
            continue;
        }
        let pos = positions.entry(run).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[*pos].push(entry);
    }
    groups.retain(|g| g.iter().any(|e| !e["inverseOperations"].as_array().unwrap().is_empty()));
    groups.sort_by_cached_key(|g| std::cmp::Reverse(created(g)));
    groups
}
fn created<'a>(entries: &[&'a Value]) -> &'a str {
    entries.iter().filter_map(|e| e["createdAt"].as_str()).max().unwrap_or("")
}
fn refused(entries:&[&Value],code:&str,reason:&str)->Value{json!({"mode":"refused","code":code,"reason":reason,"operationRunId":entries[0]["operationRunId"],"operationRevision":revision(entries.iter().copied()),"affectedPaths":affected(entries)})}
fn poststate(entries:&[&Value])->Option<BTreeMap<String,String>>{
    let mut map=BTreeMap::new();for entry in entries{for state in entry["postOperationState"].as_array()?{let path=state["path"].as_str()?.to_owned();let hash=state["contentSha256"].as_str()?.to_owned();if map.get(&path).is_some_and(|v|v!=&hash){return None;}map.insert(path,hash);}}
    let paths=affected(entries);(map.len()==paths.len()&&paths.iter().all(|p|map.contains_key(*p))).then_some(map)
}
fn plan_for(entries:&[&Value])->Value{
    if entries.iter().any(|e|e["operationKind"]=="NativeUndoUnavailable"){return refused(entries,"operation_post_state_unknown","Undo is unavailable because the complete prior file state was not captured for this turn.");}
    if entries.iter().any(|e|e.get("undoConsumedAt").is_some()){return refused(entries,"operation_already_consumed","Undo refused because this operation group was already consumed.");}
    if poststate(entries).is_none(){return refused(entries,"operation_post_state_unknown","Undo refused because this operation history does not contain a trusted post-operation file state.");}
    json!({"mode":"operation","operationRunId":entries[0]["operationRunId"],"operationRevision":revision(entries.iter().copied()),"affectedPaths":affected(entries),"inverseOperationCount":inverse(entries).len(),"operationKinds":entries.iter().filter_map(|e|e["operationKind"].as_str()).collect::<BTreeSet<_>>(),"createdAt":created(entries)})
}
/// Older versions recorded a file whose name changed only in case as created, and where a folder
/// answers to a name in any case, taking the new name away takes the only copy. Nothing in such a
/// record tells the two apart, so these files stay on the disk.
fn unproven_creations(root: &std::path::Path, entries: &[&Value]) -> BTreeSet<String> {
    let mut seen = BTreeMap::new();
    let mut unproven = BTreeSet::new();
    for entry in entries.iter().filter(|e| e["reason"] != super::undo_record::CREATED) {
        for operation in entry["inverseOperations"].as_array().into_iter().flatten().filter(|o| o["content"].is_null()) {
            let path = operation["path"].as_str().unwrap_or("");
            let mut parts = std::path::Path::new(path).ancestors().filter(|part| part.file_name().is_some());
            if parts.any(|part| *seen.entry(part).or_insert_with(|| answers_in_any_case(&root.join(part)))) {
                unproven.insert(path.to_owned());
            }
        }
    }
    unproven
}
/// Whether the last part of the name, written in the other case, is the same file or folder.
fn answers_in_any_case(path: &std::path::Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
    // Plain letters decide where there are any: folders disagree about the case of some others.
    let plain = name.bytes().any(|b| b.is_ascii_alphabetic());
    let other: String = name.chars().map(|c| {
        if plain {
            return if c.is_ascii_lowercase() { c.to_ascii_uppercase() } else { c.to_ascii_lowercase() };
        }
        let mut swapped: Vec<char> = if c.is_lowercase() { c.to_uppercase().collect() } else { c.to_lowercase().collect() };
        if swapped.len() == 1 { swapped.remove(0) } else { c }
    }).collect();
    other != name && matches!((path.canonicalize(), path.with_file_name(other).canonicalize()), (Ok(a), Ok(b)) if a == b)
}
fn latest<'a, 'g>(all: &'g [Vec<&'a Value>]) -> Option<&'g Vec<&'a Value>> {
    all.iter().find(|g| g.iter().all(|e| e.get("undoConsumedAt").is_none())).or_else(|| all.first())
}

pub fn plan(ctx: &ProjectsContext, m: &Value, run: Option<&str>) -> ProjectsResult<Value> {
    Ok(plan_from_history(&history(ctx, m)?, m, run))
}

fn plan_from_history(raw: &Value, m: &Value, run: Option<&str>) -> Value {
    // All entries have been validated. Only allocate and sort the groups
    // relevant to the requested turn, retaining order across its aliases.
    let eligible = groups(raw, m, run);
    let selected = latest(&eligible);
    let unavailable = raw["entries"].as_array().into_iter().flatten().filter(|e| {
        e["operationKind"] == "NativeUndoUnavailable" && e["workspaceId"] == m["id"]
            && run.is_none_or(|r| matches_run(r, e["operationRunId"].as_str().unwrap_or("")))
    }).max_by_key(|e| e["createdAt"].as_str().unwrap_or(""));
    if let Some(u) = unavailable {
        if selected.is_none_or(|g| g[0]["operationRunId"] == u["operationRunId"]
            || created(g) <= u["createdAt"].as_str().unwrap_or("")) {
            return json!({"mode":"none","reason":u["reason"],"snapshotFallbackAllowed":false,"snapshotFallbackReason":"incomplete_preimage"});
        }
    }
    if let Some(g) = selected {
        return plan_for(g);
    }
    let mut out=json!({"mode":"none","reason":if run.is_some(){"No typed AI operation with inverse file state was found for this turn."}else{"No typed AI operation with inverse file state was found."}});
    // Only the missing-turn fallback needs the newest group across all runs.
    if run.is_some() && groups(raw, m, None).first().is_some_and(|g| plan_for(g)["mode"] == "operation") {
        out["snapshotFallbackAllowed"] = json!(false);
    }
    out
}
// The operation also uses the internal plan. Keep its representation and
// selection rules private to the engine and type just the HTTP projection.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum UndoPlan {
    Operation(OperationPlan),
    Refused(RefusedPlan),
    None(NoPlan),
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OperationPlan {
    operation_run_id: String,
    operation_revision: String,
    affected_paths: Vec<String>,
    inverse_operation_count: usize,
    operation_kinds: Vec<String>,
    created_at: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RefusedPlan {
    code: String,
    reason: String,
    operation_run_id: String,
    operation_revision: String,
    affected_paths: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NoPlan {
    reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_fallback_allowed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_fallback_reason: Option<String>,
}

#[derive(serde::Serialize)]
struct UndoInspection {
    ok: bool,
    plan: UndoPlan,
}

#[derive(serde::Serialize)]
struct UndoRefusal {
    ok: bool,
    error: &'static str,
}

pub fn inspect(ctx: &ProjectsContext, m: &Value, run: Option<&str>) -> ProjectsResult<NativeResponse> {
    if run.is_some_and(|r| r.is_empty() || codevalanche_ai_connections::zod_len(r) > 200) {
        return Ok(NativeResponse::json(400, json!(UndoRefusal {
            ok: false, error: "Invalid Undo run identity.",
        })));
    }
    let plan = serde_json::from_value(plan(ctx, m, run)?)?;
    Ok(NativeResponse::json(200, json!(UndoInspection { ok: true, plan })))
}
fn selected<'a>(raw: &'a Value, m: &Value, selection: &Value, reviewed: bool) -> ProjectsResult<(Vec<&'a Value>, Value)> {
    let scope = if reviewed { selection["operationRunId"].as_str() } else { None };
    let mut all = groups(raw, m, scope);
    let group = all.iter().position(|g| g[0]["operationRunId"] == selection["operationRunId"]);
    let code=if reviewed{"stale_selection"}else{"operation_history_changed"};
    let reject=|reason:&str|ProjectsError::new(409,code,reason).with_details(json!({"plan":{"mode":"refused","code":code,"reason":reason,"operationRunId":selection["operationRunId"],"operationRevision":selection["operationRevision"],"affectedPaths":selection["affectedPaths"]}}));
    let index = group.ok_or_else(|| reject("Undo refused because the reviewed operation is no longer an undoable operation in this workspace."))?;
    let g = &all[index];
    if !reviewed&&latest(&all).is_none_or(|latest|latest[0]["operationRunId"]!=g[0]["operationRunId"]){return Err(reject("Undo refused because the selected operation is no longer the latest eligible operation."));}
    let p = plan_for(g);
    if p["operationRevision"]!=selection["operationRevision"]{return Err(reject("Undo refused because this operation's history changed after it was reviewed. Review the changed files again."));}
    if p["affectedPaths"]!=selection["affectedPaths"]{return Err(reject("Undo refused because the reviewed operation now affects a different set of files."));}
    if reviewed {
        let paths = affected(g);
        let at = created(g);
        for entry in raw["entries"].as_array().unwrap() {
            if entry["workspaceId"] != m["id"] || entry["operationRunId"] == g[0]["operationRunId"]
                || entry["status"] != "applied" || entry["createdAt"].as_str().unwrap_or("") <= at
            {
                continue;
            }
            let inverse_paths = entry["inverseOperations"].as_array().unwrap().iter().map(|o| &o["path"]);
            let mut touched = std::iter::once(&entry["path"]).chain(inverse_paths).filter_map(Value::as_str);
            if let Some(p) = touched.find(|p| paths.binary_search(p).is_ok()) {
                let reason = format!("Undo refused because a later AI operation also wrote {p}. Review that change before undoing this one.");
                return Err(ProjectsError::new(409, "conflicting_later_operation", &reason)
                    .with_details(json!({"plan":refused(g,"conflicting_later_operation",&reason)})));
            }
        }
    }
    if p["mode"]=="refused"{return Err(ProjectsError::new(409,p["code"].as_str().unwrap_or(""),p["reason"].as_str().unwrap_or("")).with_details(json!({"plan":p})));}Ok((all.swap_remove(index), p))
}
const UNDO_REPORT_VERSION: u8 = 1;
const UNDO_OPERATION: &str = "operation-undo";
const UNDO_SURFACES: [&str; 9] = [
    "filesystem", "git", "run-events", "conversation-projection", "sandbox",
    "browser", "database", "external-services", "memory",
];

#[derive(serde::Serialize)]
#[serde(rename_all = "kebab-case")]
enum UndoState { Verified, Unverified, NotCovered }

#[derive(serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum UndoOutcome { Full, Partial, Failed }

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UndoSurface {
    surface: &'static str,
    state: UndoState,
    #[serde(skip_serializing_if = "Option::is_none")]
    evidence_ref: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UndoReport {
    version: u8,
    operation: &'static str,
    result: UndoOutcome,
    completed_intended_scope: bool,
    surfaces: Vec<UndoSurface>,
}

fn report(mutation: &Value, kept: &BTreeSet<String>) -> UndoReport {
    let receipt=&mutation["mutationReceipt"];
    // No receipt and no changed file: every file already held its earlier content.
    let verified=receipt["verified"]==true||receipt.is_null()&&mutation["fileChanges"].as_array().is_some_and(Vec::is_empty);
    let commit=mutation["workspace"]["latestCommitSha"].as_str();
    let surfaces = UNDO_SURFACES.into_iter().map(|surface| {
        let (state, evidence_ref) = match (surface, commit) {
            ("filesystem", _) => (
                if verified { UndoState::Verified } else { UndoState::Unverified },
                Some(if receipt.is_null() { "receipt:missing".into() } else {
                    format!("receipt:{}:{}", receipt["createdAt"].as_str().unwrap_or(""), receipt["runId"].as_str().unwrap_or("no-run"))
                }),
            ),
            ("git", Some(sha)) => (UndoState::Verified, Some(format!("git:{sha}"))),
            _ => (UndoState::NotCovered, None),
        };
        UndoSurface { surface, state, evidence_ref }
    }).collect();
    UndoReport {
        version: UNDO_REPORT_VERSION,
        operation: UNDO_OPERATION,
        result: if verified && kept.is_empty() { UndoOutcome::Full } else if verified || receipt.is_null() { UndoOutcome::Partial } else { UndoOutcome::Failed },
        completed_intended_scope: verified && kept.is_empty(),
        surfaces,
    }
}
fn redo_snapshot(ctx:&ProjectsContext,m:&Value,preimage:&Value,summary:&str,turn:Option<&str>)->ProjectsResult<Value>{let files=preimage["files"].as_array().cloned().unwrap_or_default();if files.is_empty(){return Ok(Value::Null);}Ok(snapshots::record(ctx,m,"snapshot_restore","user",summary,files,turn)?["id"].clone())}
pub fn handle(ctx:&ProjectsContext,m:&Value,body:&Value)->ProjectsResult<NativeResponse>{
    let invalid=||ProjectsError::new(400,"","Invalid AI undo request").with_details(json!({"issues":[{"code":"custom","path":[],"message":"Invalid AI undo request"}]}));
    let o=body.as_object().ok_or_else(invalid)?;if o.keys().any(|k|!["fallbackSnapshotId","restoreSnapshotId","reviewedSelection","reviewedConflictAuthority"].contains(&k.as_str())){return Err(invalid());}
    for k in ["fallbackSnapshotId","restoreSnapshotId"]{if o.contains_key(k)&&body[k].as_str().is_none_or(|s|s.is_empty()||codevalanche_ai_connections::zod_len(s)>128){return Err(invalid());}}
    let reviewed=body.get("reviewedSelection");if reviewed.is_some()&&o.len()!=1{return Err(invalid());}
    if let Some(id)=body["restoreSnapshotId"].as_str(){let result=snapshots::restore_captured(ctx,m,id,body.get("reviewedConflictAuthority"))?;return Ok(NativeResponse::json(200,json!({"ok":true,"mode":"snapshot_restore","result":result})));}
    // An explicitly reviewed snapshot overwrite is independently authorized;
    // the incumbent route performs it before consulting operation history.
    if let (Some(id),Some(authority))=(body["fallbackSnapshotId"].as_str(),body.get("reviewedConflictAuthority")){
        let outcome=snapshots::restore_with_preimage(ctx,m,id,Some(authority))?;
        let redo=redo_snapshot(ctx,m,&outcome["preimageReceipt"],&format!("Captured state before restoring snapshot {id}."),outcome["result"]["snapshot"]["turnId"].as_str())?;
        return Ok(NativeResponse::json(200,json!({"ok":true,"mode":"snapshot","result":outcome["result"],"redoSnapshotId":redo})));
    }
    let mut preview = None;
    let selection=if let Some(s)=reviewed{
        let so=s.as_object().ok_or_else(invalid)?;if so.keys().any(|k|!["workspaceId","conversationId","runId","operationRunId","operationRevision","affectedPaths"].contains(&k.as_str()))||s["workspaceId"].as_str().is_none_or(|s|s.is_empty()||s.len()>128)||s["operationRunId"].as_str().is_none_or(|s|s.is_empty()||s.len()>200)||s["operationRevision"].as_str().is_none_or(|s|!regex::Regex::new("^[a-f0-9]{64}$").unwrap().is_match(s))||s["affectedPaths"].as_array().is_none_or(|a|a.is_empty()||a.len()>2000||a.iter().any(|v|v.as_str().is_none_or(|s|s.is_empty()||s.len()>1024))){return Err(invalid());}
        if s["workspaceId"]!=m["id"]||s["runId"].as_str().is_some_and(|r|!matches_run(r,s["operationRunId"].as_str().unwrap())){let reason=if s["workspaceId"]!=m["id"]{"Undo refused because the reviewed operation belongs to another workspace."}else{"Undo refused because the reviewed operation belongs to another turn than this card."};return Ok(NativeResponse::json(409,json!({"ok":false,"error":reason,"plan":{"mode":"refused","code":"stale_selection","reason":reason,"operationRunId":s["operationRunId"],"operationRevision":s["operationRevision"],"affectedPaths":s["affectedPaths"]},"selection":echo(m,s)})));}s.clone()
    } else {
        let p = plan_from_history(preview.insert(history(ctx, m)?), m, None);
        if p["mode"]!="operation"{
        if p["snapshotFallbackAllowed"]==false{return Ok(NativeResponse::json(409,json!({"ok":false,"error":p["reason"],"plan":p})));}
        if let Some(id)=body["fallbackSnapshotId"].as_str(){let outcome=snapshots::restore_with_preimage(ctx,m,id,body.get("reviewedConflictAuthority"))?;let redo=if body.get("reviewedConflictAuthority").is_some(){redo_snapshot(ctx,m,&outcome["preimageReceipt"],&format!("Captured state before restoring snapshot {id}."),outcome["result"]["snapshot"]["turnId"].as_str())?}else{Value::Null};let mut out=json!({"ok":true,"mode":"snapshot","result":outcome["result"],"redoSnapshotId":redo});if body.get("reviewedConflictAuthority").is_none(){out["operationUndoPlan"]=p;}return Ok(NativeResponse::json(200,out));}
        return Ok(NativeResponse::json(404,json!({"ok":false,"error":p["reason"],"plan":p})));
    }if body.get("fallbackSnapshotId").is_some(){let reason="The Undo plan changed. Review the changed files again before undoing them.";let mut p=p;p["mode"]=json!("refused");p["code"]=json!("stale_selection");p["reason"]=json!(reason);return Ok(NativeResponse::json(409,json!({"ok":false,"error":reason,"plan":p})));}p};
    // What an older record cannot prove the turn created stays, and the report says it is not all.
    let mut kept = BTreeSet::new();
    let result=(||{
        // For an implicit Undo, plan and prepare from the same document.
        // The serialized mutation still reads and validates it again under lock.
        let raw = match preview {
            Some(raw) => raw,
            None => history(ctx, m)?,
        };
        let (g, p) = selected(&raw, m, &selection, reviewed.is_some())?;
        let states=poststate(&g).unwrap();let operations=inverse(&g);if operations.len()>2000{return Err(ProjectsError::new(500,"","Workspace mutation exceeds its path bound."));}
        let root = ctx.root(m)?;
        kept = unproven_creations(&root, &g);
        if operations.iter().all(|v| kept.contains(v["path"].as_str().unwrap_or(""))) {
            let reason = format!("Undo refused because {} may be an earlier file whose name only changed between capital and small letters. If this turn did create it, delete it yourself.", kept.first().map_or("", String::as_str));
            return Err(ProjectsError::new(409, "operation_creation_unproven", &reason)
                .with_details(json!({"plan":refused(&g, "operation_creation_unproven", &reason)})));
        }
        let edits=operations.iter().filter(|v|!kept.contains(v["path"].as_str().unwrap_or(""))).map(|v|(v["path"].as_str().unwrap().to_owned(),v["content"].as_str().map(str::to_owned),states.get(v["path"].as_str().unwrap()).cloned())).collect();
        drop(raw);
        let operation=selection["operationRunId"].as_str().unwrap();
        let mutation=files::apply_mutation_serialized(ctx,m,"file_operation",&format!("Undid AI operation run {operation}."),edits,Some(operation),&format!("operation undo {operation}"),||{
            let raw = history(ctx, m)?;
            let (g, _) = selected(&raw, m, &selection, reviewed.is_some())?;
            if unproven_creations(&root, &g) != kept {
                return Err(ProjectsError::new(409, "operation_post_state_conflict", "workspace_undo_files_changed"));
            }
            Ok(())
        },|mutation|{
            let current = codevalanche_projects::registry::read_manifest_raw(ctx, m["id"].as_str().unwrap_or(""))?;
            ctx.authorize_workspace(&current, "workspace.edit")?;
            let root = ctx.metadata_root(&current)?;
            let path = fs::checked_path(&root, HISTORY, true)?;
            super::undo_record::forget_written_history(&path);
            // Retry only the history update. The file mutation has already run.
            for _ in 0..3 {
                let (mut raw, original, _) = history_for_write(ctx, &current)?;
                // Bind consumption to this exact revision, even if an unrelated
                // run became the newest one after the file commit.
                selected(&raw, &current, &selection, true)?;
                let entries = raw["entries"].as_array_mut().unwrap();
                for entry in entries.iter_mut().filter(|e| e["workspaceId"] == m["id"] && e["operationRunId"] == operation) {
                    entry["undoConsumedAt"] = mutation["createdAt"].clone();
                }
                let bytes = super::undo_record::encode(entries).map_err(std::io::Error::other)?;
                if super::undo_record::publish(&root, &path, original.as_deref(), &bytes)? {
                    return Ok(());
                }
            }
            Err(super::undo_record::changed_history())
        })?;
        // The files are changed: losing the way back is no reason to call this Undo failed.
        let redo=redo_after_undo(ctx,&mutation,operation).unwrap_or_default();
        Ok(json!({"ok":true,"mode":"operation","result":{"ok":true,"plan":p,"fileChanges":mutation["fileChanges"],"createdAt":mutation["createdAt"],"workspace":mutation["workspace"],"recoveryReport":report(&mutation,&kept)},"redoSnapshotId":redo}))
    })();
    match result {
        Ok(mut value) => {
            if let Some(s) = reviewed { value["selection"] = echo(m, s); }
            Ok(NativeResponse::json(200, value))
        }
        Err(mut e) => {
            // A failure after the file change (its history, activity or snapshot)
            // is not an Undo that did not happen. Say what the files hold now and
            // keep the accepted preimage, without claiming the whole Undo.
            let durable = e.details.as_mut().and_then(|v| v.as_object_mut()).and_then(|v| v.remove("durableMutation"));
            if e.status != 409 && durable.is_none() { return Err(e); }
            let mut out = json!({"ok":false,"error":e.message});
            if e.status == 409 {
                out["plan"] = e.details.as_ref().and_then(|v| v.get("plan")).cloned().unwrap_or_else(|| json!({
                    "mode":"refused","code":"operation_post_state_conflict","reason":e.message,
                    "operationRunId":selection["operationRunId"],"operationRevision":selection["operationRevision"],
                    "affectedPaths":selection["affectedPaths"]}));
            }
            if let Some(done) = durable {
                let operation = selection["operationRunId"].as_str().unwrap();
                out["result"] = json!({"ok":false,"fileChanges":done["fileChanges"],"createdAt":done["createdAt"],"recoveryReport":report(&done,&kept)});
                out["redoSnapshotId"] = redo_after_undo(ctx, &done, operation).unwrap_or_default();
            }
            if let Some(s) = reviewed { out["selection"] = echo(m, s); }
            Ok(NativeResponse::json(e.status, out))
        }
    }
}
fn redo_after_undo(ctx: &ProjectsContext, mutation: &Value, operation: &str) -> ProjectsResult<Value> {
    redo_snapshot(ctx, &mutation["workspace"], &mutation["preimageReceipt"],
        &format!("Captured state before undoing AI operation run {operation}."), Some(operation))
}
fn echo(m:&Value,s:&Value)->Value{json!({"workspaceId":m["id"],"conversationId":s["conversationId"],"runId":s["runId"],"operationRunId":s["operationRunId"],"operationRevision":s["operationRevision"],"affectedPaths":s["affectedPaths"]})}
