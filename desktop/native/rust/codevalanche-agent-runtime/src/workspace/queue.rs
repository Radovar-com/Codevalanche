//! Durable prompt queue: one ledger, generation/sequence CAS and bounded receipts.
// A legacy import fills an empty queue. It has exactly the same capacity
// as a queue built one row at a time.
use super::http::prompt_queue::LEGACY_ROWS as PENDING_ROWS;
use crate::http::runs::prompt_queue::intent::applied as applied_reply;
use codevalanche_projects::{ProjectsContext,ProjectsError,ProjectsResult,fs};
use serde_json::{json,Value,Map};
use sha2::{Digest,Sha256};
use super::{ledger,ports::{Scope,QueueRunOwner,QueueRunStatus as Status,ClaimRecoveryEvidence as Evidence}};
pub fn hash(value:&Value)->String{format!("{:x}",Sha256::digest(fs::json_stringify(value,false).as_bytes()))}
pub fn path_segment(conversation:&str)->ProjectsResult<String>{
    let c=conversation.trim();if c.is_empty()||c.encode_utf16().count()>96{return Err(ProjectsError::new(500,"","workspace_prompt_queue_conversation_invalid"));}
    let hint=regex::Regex::new("[^A-Za-z0-9_-]+").unwrap().replace_all(c,"_").chars().take(48).collect::<String>();
    Ok(format!("{}-{:x}",if hint.is_empty(){"default"}else{&hint},Sha256::digest(c.as_bytes())))
}
fn path(c:&str)->ProjectsResult<String>{Ok(format!(".creator/prompt-queues/{}.json",path_segment(c)?))}
/// Every queue write tells the wakeup's work index where it landed (#65), after
/// it landed or failed (`reportQueueLedgerMutations`).
fn update<T>(ctx:&ProjectsContext,m:&Value,conversation:&str,relative:&str,action:&str,f:impl FnOnce(Option<Value>)->ProjectsResult<(Value,T)>)->ProjectsResult<T>{
    let outcome=ledger::update(ctx,m,relative,action,f);
    super::queue_work_index::record_mutation(m["id"].as_str(),m["rootDir"].as_str(),conversation);
    outcome
}
fn legacy_path(c:&str)->String{let segment=regex::Regex::new("[^A-Za-z0-9_-]+").unwrap().replace_all(c.trim(),"_").chars().take(96).collect::<String>();format!(".creator/prompt-queues/{}.json",if segment.is_empty(){"default"}else{&segment})}
fn migrate(ctx:&ProjectsContext,m:&Value,conversation:&str)->ProjectsResult<()> {
    use codevalanche_projects::files::lease::DirectoryLease;
    let relative=legacy_path(conversation);if ledger::read(ctx,m,&relative)?.is_none(){return Ok(());}
    let current=ledger::fresh(ctx,m,"workspace.read")?;let root=ctx.metadata_root(&current)?;
    let held=DirectoryLease::ledger(ctx,&root,&format!("{relative}.lock"),"codevalanche_workspace_ledger_lock_timeout")?;
    let Some(source)=ledger::read(ctx,m,&relative)? else{return Ok(())};
    let source=parse_document(&source)?;
    if source["workspaceId"]!=m["id"]||source["conversationId"]!=conversation{return Ok(());}
    let source_path=fs::checked_path(&root,&relative,false)?;let bytes=std::fs::read(&source_path)?;
    let captured=parse_document(&serde_json::from_slice(&bytes).map_err(|_|invalid_document())?)?;
    let source_hash=hash(&source);if hash(&captured)!=source_hash{return Err(ProjectsError::new(500,"","workspace_prompt_queue_legacy_source_changed_during_capture"));}
    let now=ctx.timestamp()?;let mut quarantine=None;
    update(ctx,m,conversation,&path(conversation)?,"workspace.read",|raw|{
        let mut target=normalize(raw,m,conversation,&now)?;
        let fresh=target["queueGeneration"]=="pqg_0"&&target["sequence"]==0&&list(&target["rows"]).is_empty()&&list(&target["appliedRequests"]).is_empty()&&target["migration"].is_null()&&target["pathMigration"].is_null()&&target["legacyConflict"].is_null();
        let conflict=if !target["pathMigration"].is_null(){(target["pathMigration"]["sourceSha256"]!=source_hash).then_some("legacy_advanced_after_migration")}else{(!fresh).then_some("legacy_appeared_after_live_rows")};
        if let Some(kind)=conflict{
            let name=format!("{}.conflict-{source_hash}",source_path.file_name().unwrap().to_string_lossy());let preserve=source_path.with_file_name(&name);
            match codevalanche_fs_journal::atomic::create_new_file(&preserve,&bytes){Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists=>{},Err(e)=>return Err(e.into())}
            if std::fs::read(&preserve)?!=bytes{return Err(ProjectsError::new(500,"","workspace_prompt_queue_legacy_quarantine_conflict"));}
            quarantine=Some(preserve);if target["legacyConflict"]["kind"]!=kind||target["legacyConflict"]["legacySourceSha256"]!=source_hash{target["legacyConflict"]=json!({"kind":kind,"legacySourceSha256":source_hash,"observedAt":now,"quarantinedTo":name});}
        }else if target["pathMigration"].is_null(){target=source.clone();target["pathMigration"]=json!({"sourceSha256":source_hash,"migratedAt":now});}
        Ok((target,()))
    })?;
    if quarantine.is_some(){held.check()?;let revalidated=ledger::fresh(ctx,m,"workspace.read")?;if ctx.metadata_root(&revalidated)?!=root{return Err(ProjectsError::new(409,"","Workspace root changed."));}if std::fs::read(&source_path).is_ok_and(|v|v==bytes){std::fs::remove_file(&source_path)?;}}
    held.finish()?;Ok(())
}
pub(crate) fn refusal(reason:&str)->ProjectsError{ProjectsError::new(if reason.starts_with("stale_"){409}else if reason=="row_not_found"{404}else{422},"prompt_queue_refusal",reason)}
fn state(row:&Value)->&str{row["delivery"]["state"].as_str().unwrap_or("pending")}
/// Ș1 (28 nov): the queue document comes from disk. Its arrays, numbers and
/// names are read through these, never with `unwrap()`: a document the
/// schema let through but that is still not what this code expects ends in
/// the same refusal as an invalid queue payload.
fn list(value:&Value)->&[Value]{value.as_array().map_or(&[][..],Vec::as_slice)}
fn list_mut(value:&mut Value)->ProjectsResult<&mut Vec<Value>>{value.as_array_mut().ok_or_else(invalid_document)}
fn name(value:&Value)->ProjectsResult<&str>{value.as_str().ok_or_else(invalid_document)}
fn bump(value:&Value)->Value{json!(value.as_u64().unwrap_or(0)+1)}
pub(super) fn invalid_document()->ProjectsError{refusal("invalid_payload")}
fn parse_document(raw:&Value)->ProjectsResult<Value>{ledger::parse("queue",raw).map_err(|_|invalid_document())}
/// SOL-24n 0009: a row that waited in a paused queue when the person sent a new
/// message. It stays visible as not sent (Retry / Edit / Remove) and is never
/// dispatched, steered or folded on its own; only Retry or Send next lifts it.
/// The new message no longer waits behind it, and its words are not re-sent
/// without the person asking.
pub fn held(row:&Value)->bool{row["held"]==true}
/// Given back by the agent at Stop, and nobody pressed Send on it yet.
fn withdrawn(row:&Value)->bool{held(row)&&row["idempotencyKey"].as_str().is_some_and(|key|key.starts_with(crate::runtime::WITHDRAWN_KEY_PREFIX))}
/// F04: a row nobody asked for now: an agent's timer or monitor, or another
/// agent's message (`peers::turn`). A claim writes its claimant as the row's
/// actor, so the row's own key says it too.
pub fn automatic(row:&Value)->bool{
    use crate::peers::turn::{PEER_ACTOR,WAKE_ACTOR};
    [PEER_ACTOR,WAKE_ACTOR].iter().any(|actor|row["actor"]==*actor)
        ||row["idempotencyKey"].as_str().is_some_and(|key|key.starts_with("wake:")||key.starts_with("peer-message:"))
}
// Explicit retries are the owner's turn, but still carry the timer's saved selection.
// Keep that distinction in the row key across claims, which replace the actor.
const REQUESTED_WAKE: &str = "requested-wake:";
fn from_wake(row: &Value) -> bool {
    row["actor"] == crate::peers::turn::WAKE_ACTOR
        || row["idempotencyKey"].as_str().is_some_and(|key| key.starts_with("wake:") || key.starts_with(REQUESTED_WAKE))
}
fn request_unchanged(row: &mut Value, intent: &Value) {
    let wake = from_wake(row);
    becomes_owners(row, intent);
    if wake {
        // The request receipt still uses the caller's key, independently of this row.
        row["idempotencyKey"] = json!(format!("{REQUESTED_WAKE}{}", row["rowId"].as_str().unwrap_or_default()));
    }
}
/// A claim must still match the exact snapshot the dispatcher prepared.
pub(super) fn wake_is_current(row: &Value, scope: &Scope<'_>, owner: &dyn QueueRunOwner) -> bool {
    if !from_wake(row) {
        return true;
    }
    let saved = &row["payload"];
    let Some(current) = owner.current_wake_template(scope, saved) else { return false };
    ["modelId", "modelChoice", "mode", "nativePermission", "reasoningEffort", "executionContext"]
        .iter().all(|key| current[*key] == saved[*key])
}
fn becomes_owners(row:&mut Value,i:&Value){row["actor"]=i["actor"].clone();row["idempotencyKey"]=i["idempotencyKey"].clone();}
pub(super) fn has_automatic(snapshot:&Value)->bool{["rows","claims"].iter().any(|key|list(&snapshot[*key]).iter().any(automatic))}
pub(super) fn only_automatic_waits(snapshot:&Value)->bool{let rows=list(&snapshot["rows"]);!rows.is_empty()&&rows.iter().all(automatic)}
/// The rows that wait for a hold to end, seen as held: no reader starts them,
/// and the rows behind them go on. A view only, never written to the ledger.
pub(super) fn hold_automatic(snapshot:&mut Value){for row in snapshot["rows"].as_array_mut().into_iter().flatten().filter(|row|automatic(row)){row["held"]=json!(true);}}
pub fn empty(workspace:&Value,conversation:&str,now:&str)->Value{json!({"draftTransfer":null,"draftTransferReceipts":[],"materializationOrigin":null,"version":6,"workspaceId":workspace,"conversationId":conversation,"queueGeneration":"pqg_0","sequence":0,"dispatchPaused":false,"rows":[],"appliedRequests":[],"migration":null,"pathMigration":null,"legacyConflict":null,"updatedAt":now})}
fn normalize(raw:Option<Value>,m:&Value,conversation:&str,now:&str)->ProjectsResult<Value>{
    let mut doc=parse_document(&raw.unwrap_or_else(||empty(&m["id"],conversation,now)))?;
    if doc["conversationId"]!=conversation{return Err(ProjectsError::new(500,"","workspace_prompt_queue_conversation_mismatch"));}
    doc["version"]=json!(6);if doc["workspaceId"]=="legacy:unknown"{doc["workspaceId"]=m["id"].clone();}
    unpause_orphan(&mut doc);Ok(doc)
}
fn unpause_orphan(doc: &mut Value) {
    // A Stop holds what may start by itself; a message it already set aside never does,
    // and a message written after the Stop must not wait behind it.
    let stopped = doc["dispatchPauseReason"] == PAUSE_STOPPED;
    let waiting = list(&doc["rows"]).iter().any(|r|
        (state(r) == "pending" && !(stopped && withdrawn(r))) || (state(r) == "claimed" && r["delivery"]["startedAt"].is_null()));
    if !waiting { doc["dispatchPaused"] = json!(false); }
    // Astra's re-check (4 Dec): a queue written by the build of 4 Dec morning
    // (500d7447cb) may carry the sign-in wait in the file itself, which .28
    // refuses. Sign-in is now projected from the current native session.
    if doc["dispatchPauseReason"] == PAUSE_SESSION_EXPIRED { doc["dispatchPaused"] = json!(false); }
    if doc["dispatchPaused"] != true { clear_pause_reason(doc); }
    // The completed turn lives in history. Keep its retry payload only while its successors wait.
    if doc["dispatchPauseReason"] != PAUSE_PREVIOUS_FAILED {
        if let Some(rows)=doc["rows"].as_array_mut(){rows.retain(|row| state(row) != "failed");}
    }
}
/// Why a paused queue is paused, so the person is told WHY their messages wait
/// instead of one bare "paused" for three different causes (8 Nov 2026):
/// `stopped` — the person pressed Stop (or a queued run was cancelled);
/// `could_not_start` — the background dispatcher could not start the head;
/// `previous_failed` — the run before these messages failed or was interrupted;
/// `session_expired` — the person's Codevalanche session ended, so nothing may
/// be sent; the background dispatcher lifts this pause itself once the session
/// is current again (`queue_tick.rs`).
pub const PAUSE_STOPPED:&str="stopped";
pub const PAUSE_COULD_NOT_START:&str="could_not_start";
pub const PAUSE_PREVIOUS_FAILED:&str="previous_failed";
pub const PAUSE_SESSION_EXPIRED:&str="session_expired";
/// The background dispatcher's own pauses carry these idempotency-key prefixes
/// (`queue_tick.rs`); every other `pause` is the person's.
pub const BACKGROUND_REFUSAL_KEY_PREFIX:&str="background-refusal:";
fn pause_reason_for(key:Option<&str>)->&'static str{
    match key{
        Some(k) if k.starts_with(BACKGROUND_REFUSAL_KEY_PREFIX)=>PAUSE_COULD_NOT_START,
        _=>PAUSE_STOPPED,
    }
}
/// Hands-free (owner incident 12 Nov 2026): phrases said while the agent worked
/// are not held when that turn fails. Nobody in a voice conversation sees or
/// presses Retry, so holding them meant the agent never heard them and the next
/// phrase ran ahead of them. Rows that carry the voice-turn instruction run next,
/// in order (they fold into one turn); typed rows and a Stop still pause.
fn only_spoken_rows_wait(rows:&[Value])->bool{
    let waiting:Vec<&Value>=rows.iter().filter(|r|state(r)=="pending").collect();
    !waiting.is_empty()&&waiting.iter().all(|r|r["payload"]["body"].as_str().is_some_and(super::queue_coalesce::has_voice))
}
fn pause(doc:&mut Value,reason:&str){doc["dispatchPaused"]=json!(true);doc["dispatchPauseReason"]=json!(reason);}
fn clear_pause_reason(doc:&mut Value){if let Some(o)=doc.as_object_mut(){o.shift_remove("dispatchPauseReason");}}
fn expire(doc:&mut Value,now:&str)->bool{
    let at=chrono::DateTime::parse_from_rfc3339(now).unwrap();let mut changed=false;
    for row in doc["rows"].as_array_mut().into_iter().flatten(){if state(row)=="claimed"&&(row["delivery"]["startedAt"].is_null()||row["delivery"]["serverRunId"].is_null()||row["delivery"]["serverRunKind"].is_null())&&row["delivery"]["leaseExpiresAt"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()).is_none_or(|t|t<=at){row["revision"]=bump(&row["revision"]);row["updatedAt"]=json!(now);row["delivery"]=json!({"state":"pending"});changed=true;}}
    if changed{doc["sequence"]=bump(&doc["sequence"]);doc["updatedAt"]=json!(now);}changed
}
pub fn snapshot(doc:&Value)->Value{
    let rows=list(&doc["rows"]);let mut out=json!({"workspaceId":doc["workspaceId"],"conversationId":doc["conversationId"],"queueGeneration":doc["queueGeneration"],"sequence":doc["sequence"],"dispatchPaused":doc["dispatchPaused"],"rows":rows.iter().filter(|r|state(r)=="pending").collect::<Vec<_>>(),"claims":rows.iter().filter(|r|state(r)=="claimed").collect::<Vec<_>>(),"steering":rows.iter().filter(|r|state(r)=="steering").collect::<Vec<_>>(),"migration":doc["migration"],"legacyConflict":doc["legacyConflict"],"capabilities":{"liveInterjection":false}});
    // Only a paused queue names a reason; an unpaused snapshot keeps its old shape.
    if doc["dispatchPaused"]==true{if let Some(reason)=doc["dispatchPauseReason"].as_str(){out["dispatchPauseReason"]=json!(reason);}}
    if let Some(row) = rows.iter().find(|row| state(row) == "failed") {
        let p = &row["payload"];
        let body = p["displayBody"].as_str().filter(|s| !s.trim().is_empty()).or(p["body"].as_str()).unwrap_or("");
        out["previousFailure"] = json!({"rowId": row["rowId"], "body": body});
    }
    out
}
pub fn payload_hash(payload:&Value)->String{
    let mut p=Map::new();
    if payload["queuePayloadVersion"]==2{p.insert("queuePayloadVersion".into(),json!(2));p.insert("nativePermission".into(),payload["nativePermission"].clone());}
    for k in ["id","conversationId","body","displayBody","createdAt","workspaceRevision","attachments","modelId"]{p.insert(k.into(),payload.get(k).cloned().unwrap_or(Value::Null));}
    for k in ["modelChoice","executionContext","startupSteer"]{if let Some(v)=payload.get(k){p.insert(k.into(),v.clone());}}
    p.insert("reasoningEffort".into(),payload["reasoningEffort"].clone());
    for k in ["nativeParameter","nativeParameterBindingKey"]{if let Some(v)=payload.get(k){p.insert(k.into(),v.clone());}}
    for k in ["mode","attachmentBatchId","replaceRunId"]{p.insert(k.into(),payload.get(k).cloned().unwrap_or(Value::Null));}
    hash(&Value::Object(p))
}
fn valid_permission(value:&Value)->bool{
    if value.is_null(){return true}let Some(id)=value["value"].as_str() else{return false};if id.is_empty()||id.trim()!=id{return false}
    match value["contractId"].as_str(){
        Some("codex")=>value["native"]["permissions"]==id,
        Some("claude-code")=>value["native"]["permissionMode"]==id,
        Some("zcode")=>value["native"]["mode"]==id&&["plan","build","edit","yolo","auto","codevalanche:harness-default"].contains(&id),
        Some("gemini-cli")=>value["native"]["approvalMode"]==id&&(id=="codevalanche:harness-default"||regex::Regex::new("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$").unwrap().is_match(id)),
        _=>false,
    }
}
/// "Automatic" names no model and a whole agent-default choice; every other row names its model.
fn names_its_model(v:&Value)->bool{
    if v["modelChoice"]["kind"]=="agent_default"{!super::queue_coalesce::payload_blocked(v)}else{v["modelId"].is_string()}
}
pub fn valid_payload_schema(raw:&Value)->bool {
    let Ok(v)=ledger::parse("payload",raw) else{return false};
    if !names_its_model(&v){return false;}
    if reference_prompt(v["body"].as_str().unwrap_or(""),&v["references"]).is_none() || !valid_permission(&v["nativePermission"]) || (v["queuePayloadVersion"]==2)!=v.get("nativePermission").is_some() || (v["nativePermission"].is_object()&&v["modelChoice"]["harnessId"]!=v["nativePermission"]["contractId"]) || v.get("nativeParameter").is_some()!=v.get("nativeParameterBindingKey").is_some(){return false;}
    let mut ids=std::collections::BTreeSet::new();for a in v["attachments"].as_array().into_iter().flatten(){if let Some(id)=a["id"].as_str(){if !ids.insert(id){return false;}}} ids.len()<=12
}
/// zod 4's `z.string().datetime()` (what `WorkspacePromptQueueRunnableTimestampSchema`
/// is): date and time with seconds and a literal `Z`, no offset, ASCII digits.
fn runnable_timestamp(text:&str)->bool{
    static DATETIME:std::sync::LazyLock<regex::Regex>=std::sync::LazyLock::new(||regex::Regex::new(concat!("^(?:(?:[0-9][0-9][2468][048]|[0-9][0-9][13579][26]|[0-9][0-9]0[48]|[02468][048]00|[13579][26]00)-02-29|[0-9]{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12][0-9]|3[01])|(?:0[469]|11)-(?:0[1-9]|[12][0-9]|30)|(?:02)-(?:0[1-9]|1[0-9]|2[0-8])))T(?:(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\\.[0-9]+)?(?:Z))$")).unwrap());
    DATETIME.is_match(text)
}
/// `parsePayloadBounded`, in its order: the schema parse (whose one special
/// answer is the body's own length), the harness-default model refusal, the
/// displayed words' length, the runnable timestamp, the conversation scope,
/// then the serialized size.
fn payload(raw:&Value,conversation:&str)->ProjectsResult<Value>{
    let mut raw=raw.clone();if let Some(o)=raw.as_object_mut(){o.remove("skills");}
    // `body` is the zod schema's (code points); `displayBody` is `.length` (UTF-16 units), checked below.
    if raw["body"].as_str().is_some_and(|s|codevalanche_ai_connections::zod_len(s)>80_000){return Err(refusal("body_too_long"));}
    let value=ledger::parse("payload",&raw).map_err(|_|refusal("invalid_payload"))?;
    if !names_its_model(&value)||reference_prompt(value["body"].as_str().unwrap_or(""),&value["references"]).is_none(){return Err(refusal("invalid_payload"));}
    if (value["queuePayloadVersion"]==2)!=value.get("nativePermission").is_some(){return Err(refusal("invalid_payload"));}
    if !valid_permission(&value["nativePermission"]){return Err(refusal("invalid_payload"));}
    if value["nativePermission"].is_object()&&value["modelChoice"]["harnessId"]!=value["nativePermission"]["contractId"]{return Err(refusal("invalid_payload"));}
    if value.get("nativeParameter").is_some()!=value.get("nativeParameterBindingKey").is_some(){return Err(refusal("invalid_payload"));}
    let mut ids=std::collections::BTreeSet::new();for attachment in list(&value["attachments"]){if let Some(id)=attachment["id"].as_str(){if !ids.insert(id){return Err(refusal("invalid_payload"));}}}
    if ids.len()>12{return Err(refusal("invalid_payload"));}
    // #117 / the legacy harness-default row: a NEW or edited row never names it.
    if super::queue_coalesce::harness_default(&value["modelId"])||super::queue_coalesce::harness_default(&value["modelChoice"]["modelId"]){return Err(refusal("invalid_payload"));}
    if value["displayBody"].as_str().is_some_and(|s|s.encode_utf16().count()>80_000){return Err(refusal("body_too_long"));}
    if !value["createdAt"].as_str().is_some_and(runnable_timestamp){return Err(refusal("invalid_payload"));}
    if value["conversationId"].as_str().is_some_and(|s|s!=conversation){return Err(refusal("conversation_scope_mismatch"));}
    if fs::json_stringify(&value,false).len()>1_091_072{return Err(refusal("payload_too_large"));}
    Ok(value)
}
fn payload_scope<'a>(doc:&'a Value,payload:&Value)->&'a str{if doc["materializationOrigin"]["sourceConversationId"].as_str().is_some_and(|s|payload["conversationId"]==s){doc["materializationOrigin"]["sourceConversationId"].as_str().unwrap_or("")}else{doc["conversationId"].as_str().unwrap_or("")}}
fn lease_expiry(now:&str)->String{(chrono::DateTime::parse_from_rfc3339(now).unwrap()+chrono::Duration::seconds(60)).to_rfc3339_opts(chrono::SecondsFormat::Millis,true)}
fn owned(row:&Value,i:&Value)->bool{state(row)=="claimed"&&["actor"].iter().all(|k|row[*k]==i[*k])&&["claimId","claimantId"].iter().all(|k|row["delivery"][*k]==i[*k])}
// An editing row keeps its place. Only the displayed revision can release it.
// Change just the person's words, keeping the validated files and native choices.
fn change_waiting(doc: &Value, row: &mut Value, intent: &Value, now: &str) -> ProjectsResult<()> {
    if row["revision"] != intent["expectedRowRevision"] {
        return Err(refusal("stale_row_revision"));
    }
    if intent["kind"] == "begin_edit" {
        if super::queue_coalesce::payload_blocked(&row["payload"]) {
            return Err(refusal("invalid_payload"));
        }
        // Reopening after a reload fences out a previous editor.
        row["editing"] = json!(true);
    } else {
        if row["editing"] != true {
            return Err(refusal("stale_row_revision"));
        }
        if intent["kind"] == "save_edit" {
            let text = intent["payload"].as_str().filter(|s| !s.trim().is_empty())
                .ok_or_else(|| refusal("invalid_payload"))?;
            let mut p = row["payload"].clone();
            let body = p["body"].as_str().ok_or_else(|| refusal("invalid_payload"))?;
            let shown = p["displayBody"].as_str();
            let suffix = body.strip_prefix(shown.unwrap_or(body)).ok_or_else(|| refusal("invalid_payload"))?;
            let corrected = format!("{text}{suffix}");
            if shown.is_some() {
                p["displayBody"] = json!(text);
            }
            p["body"] = json!(corrected);
            let validated = payload(&p, payload_scope(doc, &p))?;
            row["snapshotSha256"] = json!(payload_hash(&validated));
            row["payload"] = validated;
            row["actor"] = intent["actor"].clone();
        }
        if let Some(fields) = row.as_object_mut() {
            fields.shift_remove("editing");
        }
    }
    row["revision"] = bump(&row["revision"]);
    row["updatedAt"] = json!(now);
    Ok(())
}

/// Pure reducer kept public for differential conservation against Node.
pub fn reduce(doc:&Value,i:&Value,now:&str,status:Status,evidence:Evidence,ids:&mut dyn FnMut(&str)->String)->ProjectsResult<Value>{reduce_held(doc,i,now,status,evidence,false,ids)}
/// `automatic_waits`: the conversation holds the turns nobody asked for now (F04).
fn reduce_held(doc:&Value,i:&Value,now:&str,status:Status,evidence:Evidence,automatic_waits:bool,ids:&mut dyn FnMut(&str)->String)->ProjectsResult<Value>{
    let mut next=doc.clone();let mut rows=list(&doc["rows"]).to_vec();let kind=i["kind"].as_str().unwrap_or("");let idx=rows.iter().position(|r|r["rowId"]==i["rowId"]);
    let pending=|r:&&Value|state(r)=="pending";
    let blocked=|r:&Value|super::queue_coalesce::payload_blocked(&r["payload"]);
    let waits=|r:&Value|automatic_waits&&automatic(r);
    // A blocked row stays visible (with Remove) but never acquires a delivery.
    if ["claim","start_claim","rebind_claim","reserve_steer"].contains(&kind)&&idx.is_some_and(|at|blocked(&rows[at])){return Err(refusal("invalid_payload"));}
    if matches!(kind, "claim" | "coalesce" | "reserve_steer") && idx.is_some_and(|at| {
        held(&rows[at]) || (kind != "reserve_steer" && waits(&rows[at])) || (state(&rows[at]) == "pending"
            && rows[..=at].iter().any(|r| r["editing"] == true && !held(r)))
    }) {
        return Err(refusal("head_not_claimable"));
    }
    let live_claim=|r:&Value|state(r)=="claimed"&&(super::queue_coalesce::truthy(&r["delivery"]["startedAt"])||super::queue_coalesce::truthy(&r["delivery"]["serverRunId"])||!blocked(r));
    let runnable_head=rows.iter().position(|r|state(r)=="pending"&&!blocked(r)&&!held(r)&&!waits(r));
    match kind{
        "pause"=>{
            let reason=pause_reason_for(i["idempotencyKey"].as_str());
            pause(&mut next,reason);
            // A message on its way into the turn the person stops may come back here after the Stop.
            // It waits then, in sight, for "Send": no other row may be left to keep the queue paused.
            if reason==PAUSE_STOPPED{for row in rows.iter_mut().filter(|r|state(r)=="steering"&&!held(r)){row["held"]=json!(true);row["revision"]=bump(&row["revision"]);row["updatedAt"]=json!(now);}}
        },"resume"=>{
            // 1.1.70 review #14: a resume sent for one pause (a held message
            // the live turn could not take after a failed run) never lifts a
            // later one: a Stop pressed meanwhile stays.
            if let Some(wanted)=i["onlyIfPausedFor"].as_str(){if doc["dispatchPaused"]==true&&doc["dispatchPauseReason"].as_str()!=Some(wanted){return Err(refusal("pause_reason_changed"));}}
            next["dispatchPaused"]=json!(false);clear_pause_reason(&mut next);},
        "enqueue"=>{
            if rows.iter().filter(pending).count()>=PENDING_ROWS{return Err(refusal("queue_full"));}
            let p=payload(&i["payload"],payload_scope(doc,&i["payload"]))?;
            let mut row=json!({"rowId":ids("pqr"),"revision":1,"snapshotSha256":payload_hash(&p),"actor":i["actor"],"createdAt":now,"updatedAt":now,"idempotencyKey":i["idempotencyKey"],"delivery":{"state":"pending"},"payload":p});
            if !doc["materializationOrigin"].is_null(){row["materializedConversationId"]=doc["conversationId"].clone();}
            // SOL-24n 0009: a new message never waits behind a paused queue. The
            // rows that were waiting when it paused are held (shown not sent) and
            // the queue goes on with the new message. A queue the person paused
            // with Stop keeps holding what joins it until they resume it.
            // An ended session holds nothing either: the new message joins the
            // line, and the line leaves in order once the person signs in again.
            if doc["dispatchPaused"]==true&&doc["dispatchPauseReason"]!=PAUSE_STOPPED{
                for old in rows.iter_mut().filter(|r| state(r) == "pending" && !held(r)) {
                    old["held"] = json!(true);
                    // The queue sequence fences the old delivery state. Holding a row
                    // does not change the edit reservation that identifies its drafts.
                    if old["editing"] != true {
                        old["revision"] = bump(&old["revision"]);
                    }
                    old["updatedAt"] = json!(now);
                }
                next["dispatchPaused"]=json!(false);clear_pause_reason(&mut next);
            }
            if i["priority"]=="front"{let at=rows.iter().position(|r|state(r)=="pending").unwrap_or(rows.len());rows.insert(at,row);}else{rows.push(row);}
        },
        // A message the agent gave back unread at Stop (`runtime::steer_withdrawal`).
        // It was sent before every row that still waits, and only the person starts it.
        "restore_steer"=>{
            let p=payload(&i["payload"],payload_scope(doc,&i["payload"]))?;
            let at=rows.iter().position(|r|state(r)=="pending"&&!withdrawn(r)).unwrap_or(rows.len());
            let mut row=json!({"rowId":ids("pqr"),"revision":1,"snapshotSha256":payload_hash(&p),"actor":i["actor"],"createdAt":now,"updatedAt":now,"idempotencyKey":i["idempotencyKey"],"delivery":{"state":"pending"},"held":true,"payload":p});
            if !doc["materializationOrigin"].is_null(){row["materializedConversationId"]=doc["conversationId"].clone();}
            rows.insert(at,row);
        },
        "begin_edit"|"save_edit"|"cancel_edit"|"edit"|"remove"|"move"|"promote"|"retry"=>{
            let at=idx.ok_or_else(||refusal("row_not_found"))?;
            if kind == "retry" && state(&rows[at]) == "failed" && doc["dispatchPauseReason"] == PAUSE_PREVIOUS_FAILED {
                // A confirmed failed run may be sent again only by an explicit retry.
                // Fresh identities prevent the dispatcher from replaying the old claim receipt.
                let mut retry = rows.remove(at);
                retry["rowId"] = json!(ids("pqr"));
                retry["payload"]["id"] = json!(ids("draft"));
                retry["payload"]["createdAt"] = json!(now);
                retry["snapshotSha256"] = json!(payload_hash(&retry["payload"]));
                retry["delivery"] = json!({"state":"pending"});
                retry["revision"] = json!(1);
                request_unchanged(&mut retry, i);
                retry["createdAt"] = json!(now);
                retry["updatedAt"] = json!(now);
                rows.insert(0, retry);
                next["rows"] = json!(rows);
                next["dispatchPaused"] = json!(false);
                clear_pause_reason(&mut next);
                return Ok(next);
            }
            if state(&rows[at])!="pending"{return Err(refusal("claimed_row_immutable"));}
            if matches!(kind,"begin_edit"|"save_edit"|"cancel_edit") {
                change_waiting(doc, &mut rows[at], i, now)?;
                if kind == "save_edit" { becomes_owners(&mut rows[at], i); }
            } else if (rows[at]["editing"] == true && kind != "remove")
                || (kind == "remove" && (rows[at]["editing"] == true || i.get("expectedRowRevision").is_some())
                    && rows[at]["revision"] != i["expectedRowRevision"]) {
                return Err(refusal("stale_row_revision"));
            } else if kind=="edit"{if rows[at]["revision"]!=i["expectedRowRevision"]{return Err(refusal("stale_row_revision"));}let p=payload(&i["payload"],payload_scope(doc,&i["payload"]))?;rows[at]["payload"]=p.clone();rows[at]["snapshotSha256"]=json!(payload_hash(&p));rows[at]["revision"]=bump(&rows[at]["revision"]);becomes_owners(&mut rows[at],i);rows[at]["updatedAt"]=json!(now);}
            else if kind=="remove"{rows.remove(at);}else{
                // SOL-24n 0009: Retry / Send next is the person asking for a held row.
                if (kind=="retry"||kind=="promote")&&held(&rows[at]){if let Some(o)=rows[at].as_object_mut(){o.shift_remove("held");}rows[at]["revision"]=bump(&rows[at]["revision"]);rows[at]["updatedAt"]=json!(now);}
                // F04: and for one that waits only because nobody had asked for it now.
                if (kind=="retry"||kind=="promote")&&waits(&rows[at]){request_unchanged(&mut rows[at],i);rows[at]["revision"]=bump(&rows[at]["revision"]);rows[at]["updatedAt"]=json!(now);}
                let slots:Vec<usize>=rows.iter().enumerate().filter(|(_,r)|state(r)=="pending").map(|(i,_)|i).collect();let mut ordered:Vec<Value>=slots.iter().map(|i|rows[*i].clone()).collect();let Some(from)=slots.iter().position(|n|*n==at) else{return Err(refusal("invalid_move"));};let target=if kind=="move"{i["targetIndex"].as_u64().unwrap_or(u64::MAX) as usize}else{0};if target>=ordered.len(){return Err(refusal("invalid_move"));}let row=ordered.remove(from);ordered.insert(target,row);for (at,row) in slots.into_iter().zip(ordered){rows[at]=row;}
                if kind == "retry" || (kind == "promote" && doc["dispatchPauseReason"] == PAUSE_PREVIOUS_FAILED) {
                    next["dispatchPaused"] = json!(false);
                    clear_pause_reason(&mut next);
                }
            }
        },
        "claim"=>{
            if doc["dispatchPaused"]==true{return Err(refusal("queue_paused"));}
            if rows.iter().any(live_claim)||runnable_head.is_none_or(|at|rows[at]["rowId"]!=i["rowId"]){return Err(refusal("head_not_claimable"));}
            let Some(row)=idx.and_then(|at|rows.get_mut(at)) else{return Err(refusal("head_not_claimable"));};row["revision"]=bump(&row["revision"]);row["actor"]=i["actor"].clone();row["updatedAt"]=json!(now);row["delivery"]=json!({"state":"claimed","claimId":i["claimId"],"claimantId":i["claimantId"],"claimedAt":now,"leaseExpiresAt":lease_expiry(now),"startedAt":null,"serverRunId":null,"serverRunKind":null});
        },
        // B7/P5: the follow-ups right behind the runnable head folded into it,
        // re-derived from this document and refused unless the dispatcher named
        // exactly the same rows (`workspacePromptQueueCoalesce.ts`).
        "coalesce"=>{
            if doc["dispatchPaused"]==true{return Err(refusal("queue_paused"));}
            if rows.iter().any(live_claim){return Err(refusal("head_not_claimable"));}
            let Some(at)=runnable_head.filter(|at|rows[*at]["rowId"]==i["rowId"]) else{return Err(refusal("head_not_claimable"))};
            let actor=i["actor"].as_str().unwrap_or("");let named:Vec<&Value>=i["absorbedRowIds"].as_array().map(|a|a.iter().collect()).unwrap_or_default();
            let plan=super::queue_coalesce::plan(&rows,at,actor).filter(|p|p.absorbed.len()==named.len()&&p.absorbed.iter().zip(&named).all(|(r,id)|r["rowId"]==**id)).ok_or_else(||refusal("head_not_claimable"))?;
            let p=payload(&plan.payload,payload_scope(doc,&plan.payload))?;
            rows.retain(|r|!named.contains(&&r["rowId"]));
            let row=&mut rows[at];row["revision"]=bump(&row["revision"]);row["snapshotSha256"]=json!(payload_hash(&p));row["updatedAt"]=json!(now);row["payload"]=p;
        },
        "renew_claim"|"start_claim"|"rebind_claim"|"release_claim"|"complete_claim"=>{
            let at=idx.ok_or_else(||refusal("claim_not_owned"))?;if !owned(&rows[at],i){return Err(refusal("claim_not_owned"));}
            let row=&mut rows[at];let d=&row["delivery"];let started=!d["startedAt"].is_null();
            match kind{
                "renew_claim"=>{if started{return Err(refusal("claim_not_owned"));}row["delivery"]["leaseExpiresAt"]=json!(lease_expiry(now));},
                "start_claim"=>{
                    if doc["dispatchPaused"]==true{return Err(refusal("queue_paused"));}
                    if started&&d["serverRunId"]==i["serverRunId"]&&d["serverRunKind"]==i["serverRunKind"]{return Ok(next);}
                    if !d["serverRunId"].is_null()||!d["serverRunKind"].is_null(){return Err(refusal("server_run_mismatch"));}
                    row["delivery"]["startedAt"]=json!(now);row["delivery"]["serverRunId"]=i["serverRunId"].clone();row["delivery"]["serverRunKind"]=i["serverRunKind"].clone();row["delivery"]["leaseExpiresAt"]=json!(lease_expiry(now));
                },
                "rebind_claim"=>{if !started||d["serverRunId"]!=i["previousServerRunId"]||d["serverRunKind"]!="agent_loop"||i["serverRunKind"]!="agent_loop"{return Err(refusal("server_run_mismatch"));}row["delivery"]["serverRunId"]=i["serverRunId"].clone();row["delivery"]["serverRunKind"]=i["serverRunKind"].clone();row["delivery"]["leaseExpiresAt"]=json!(lease_expiry(now));},
                "complete_claim"=>{
                    if !started{return Err(refusal("claim_not_owned"));}if d["serverRunId"]!=i["serverRunId"]{return Err(refusal("server_run_mismatch"));}
                    if [Status::Running,Status::Unknown].contains(&status){return Err(refusal("run_not_terminal"));}if status!=Status::Completed{return Err(refusal("terminal_status_mismatch"));}rows.remove(at);next["rows"]=json!(rows);return Ok(next);
                },
                _=>{
                    let recoverable=started&&!d["serverRunId"].is_null()&&!d["serverRunKind"].is_null();
                    if recoverable&&d["serverRunId"]!=i["serverRunId"]||!recoverable&&i.get("serverRunId").is_some(){return Err(refusal("server_run_mismatch"));}
                    if recoverable{
                        if status==Status::Unknown&&evidence==Evidence::NoLiveRun{rows.remove(at);next["rows"]=json!(rows);return Ok(next);}
                        if [Status::Running,Status::Unknown].contains(&status){return Err(refusal("run_not_terminal"));}if status==Status::Completed{return Err(refusal("terminal_status_mismatch"));}
                        if [Status::Failed,Status::Interrupted,Status::CancelRequested,Status::Cancelled].contains(&status) {
                            let stopped = [Status::CancelRequested,Status::Cancelled].contains(&status)
                                || (doc["dispatchPaused"] == true && doc["dispatchPauseReason"] != PAUSE_PREVIOUS_FAILED && doc["dispatchPauseReason"] != PAUSE_SESSION_EXPIRED);
                            if stopped {
                                rows.remove(at);
                                pause(&mut next, PAUSE_STOPPED);
                            } else if only_spoken_rows_wait(&rows) {
                                rows.remove(at);
                            } else {
                                rows[at]["delivery"] = json!({"state":"failed"});
                                pause(&mut next, PAUSE_PREVIOUS_FAILED);
                            }
                            next["rows"] = json!(rows);
                            return Ok(next);
                        }
                    }
                    row["delivery"]=json!({"state":"pending"});
                }
            }
            row["revision"]=bump(&row["revision"]);row["actor"]=i["actor"].clone();row["updatedAt"]=json!(now);
        },
        "reserve_steer"=>{
            let at=idx.ok_or_else(||refusal("row_not_found"))?;let row=&mut rows[at];
            if row["payload"]["id"]!=i["promptId"]{return Err(refusal("steer_row_mismatch"));}
            if i.get("snapshotSha256").is_some_and(|hash|row["snapshotSha256"]!=*hash){return Err(refusal("steer_row_mismatch"));}
            if state(row)=="steering"{if row["delivery"]["steerId"]==i["steerId"]&&row["delivery"]["deliveryId"]==i["deliveryId"]{return Ok(next);}if row["delivery"]["outcome"]!="unresolved"{return Err(refusal("steer_not_owned"));}}
            else if state(row)!="pending"{return Err(refusal("claimed_row_immutable"));}
            // 1.1.70.4 Astra #2: after Stop nothing more is sent into the run; the
            // check is in the same operation that would reserve the row.
            else if doc["dispatchPaused"]==true&&doc["dispatchPauseReason"].as_str()==Some(PAUSE_STOPPED){return Err(refusal("queue_paused"));}
            row["revision"]=bump(&row["revision"]);row["actor"]=i["actor"].clone();row["updatedAt"]=json!(now);row["delivery"]=json!({"state":"steering","steerId":i["steerId"],"deliveryId":i["deliveryId"],"runId":i["runId"],"reservedAt":now,"outcome":"reserved"});
        },
        "settle_steer"=>{
            let at=idx.ok_or_else(||refusal("steer_not_owned"))?;let row=&mut rows[at];if state(row)!="steering"||row["actor"]!=i["actor"]||row["delivery"]["steerId"]!=i["steerId"]||row["delivery"]["deliveryId"]!=i["deliveryId"]{return Err(refusal("steer_not_owned"));}
            if i["resolution"]=="delivered"||i["resolution"]=="discarded"{rows.remove(at);next["rows"]=json!(rows);return Ok(next);}
            row["revision"]=bump(&row["revision"]);row["actor"]=i["actor"].clone();row["updatedAt"]=json!(now);if i["resolution"]=="refused"{row["delivery"]=json!({"state":"pending"});}else{row["delivery"]["outcome"]=json!(if i["resolution"]=="unresolved"{"unresolved"}else{"unknown"});}
        },
        "clear"=>{rows.retain(|r|state(r)=="steering"||(state(r)=="claimed"&&["startedAt","serverRunId","serverRunKind"].iter().any(|k|!r["delivery"][*k].is_null())));next["queueGeneration"]=json!(ids("pqg"));},
        "cancel_conversation"=>{if ![Status::CancelRequested,Status::Cancelled].contains(&status){return Err(refusal(if [Status::Running,Status::Unknown].contains(&status){"run_not_terminal"}else{"terminal_status_mismatch"}));}rows.clear();next["queueGeneration"]=json!(ids("pqg"));},
        "import_legacy"=>{
            if !rows.is_empty(){return Err(refusal("server_not_empty"));}let source=i["rows"].as_array().ok_or_else(||refusal("invalid_payload"))?;if source.is_empty(){return Err(refusal("invalid_payload"));}if source.len()>PENDING_ROWS{return Err(refusal("queue_full"));}
            for p in source{let p=payload(p,name(&doc["conversationId"])?)?;rows.push(json!({"rowId":ids("pqr"),"revision":1,"snapshotSha256":payload_hash(&p),"actor":i["actor"],"createdAt":now,"updatedAt":now,"idempotencyKey":i["idempotencyKey"],"delivery":{"state":"pending"},"payload":p}));}
            let fingerprint=hash(&json!(rows.iter().map(|r|r["snapshotSha256"].clone()).collect::<Vec<_>>()));let receipt=hash(&json!({"kind":"prompt_queue.legacy_import","workspaceId":doc["workspaceId"],"conversationId":doc["conversationId"],"sourceFingerprintSha256":fingerprint,"importedRowCount":rows.len(),"importedAt":now}));next["migration"]=json!({"importedAt":now,"importedRowCount":rows.len(),"sourceFingerprintSha256":fingerprint,"receiptSha256":receipt});
        },
        _=>return Err(refusal("invalid_payload")),
    }
    next["rows"]=json!(rows);Ok(next)
}
/// Session expiry is an account fact. Read it at presentation time, including
/// when a signed-out shell cannot wake the authenticated queue route.
pub fn present_sign_in_wait(snapshot: &mut Value, session_expired: bool) {
    if session_expired && snapshot["dispatchPaused"] != true && list(&snapshot["claims"]).is_empty()
        && list(&snapshot["rows"]).iter().any(|row| !held(row) && !super::queue_coalesce::payload_blocked(&row["payload"])) {
        snapshot["dispatchPaused"] = json!(true);
        snapshot["dispatchPauseReason"] = json!(PAUSE_SESSION_EXPIRED);
    }
}
pub fn read(ctx: &ProjectsContext, m: &Value, conversation: &str) -> ProjectsResult<Value> {
    Ok(snapshot(&read_document(ctx, m, conversation)?))
}

fn read_document(ctx: &ProjectsContext, m: &Value, conversation: &str) -> ProjectsResult<Value> {
    migrate(ctx, m, conversation)?;
    let relative = path(conversation)?;
    let now = ctx.timestamp()?;
    let raw = ledger::read(ctx, m, &relative)?;
    let legacy_session_pause = raw.as_ref().is_some_and(|doc| doc["dispatchPauseReason"] == PAUSE_SESSION_EXPIRED);
    let mut doc = normalize(raw, m, conversation, &now)?;
    if !doc["draftTransfer"].is_null() {
        finish_transfer(ctx, m)?;
        return read_document(ctx, m, conversation);
    }
    assert_origin(ctx, m, &doc)?;
    if expire(&mut doc, &now) || legacy_session_pause {
        return update(ctx, m, conversation, &relative, "workspace.read", |raw| {
            let mut doc = normalize(raw, m, conversation, &now)?;
            expire(&mut doc, &now);
            let observed = doc.clone();
            Ok((doc, observed))
        });
    }
    Ok(doc)
}
/// Reconstruct Zod route output in schema declaration order before receipt hashing.
fn canonical_intent(raw:&Value,actor:&str)->ProjectsResult<Value>{
 let kind=raw["kind"].as_str().ok_or_else(||refusal("invalid_payload"))?;
 let fields:&[&str]=match kind{
  "pause"|"clear"=>&[],"resume"=>&["onlyIfPausedFor"],"claim"|"renew_claim"=>&["claimantId","claimId","rowId"],
  "start_claim"=>&["claimantId","claimId","serverRunId","serverRunKind","rowId"],
  "release_claim"=>&["claimantId","claimId","serverRunId","rowId"],
  "rebind_claim"=>&["claimantId","claimId","pausedRunId","previousServerRunId","resumeAttemptId","serverRunId","serverRunKind","rowId"],
  "complete_claim"=>&["claimantId","claimId","serverRunId","rowId"],"cancel_conversation"=>&["serverRunId","serverRunKind"],
  "enqueue"=>&["priority","payload"],"edit"|"save_edit"=>&["expectedRowRevision","rowId","payload"],"begin_edit"|"cancel_edit"|"remove"=>&["expectedRowRevision","rowId"],"promote"|"retry"=>&["rowId"],"move"=>&["rowId","targetIndex"],"import_legacy"=>&["rows"],
  // Internal-only intents do not pass through the HTTP route schema.
  _=>{let mut o=raw.as_object().cloned().ok_or_else(||refusal("invalid_payload"))?;o.shift_remove("conversationId");o.insert("actor".into(),json!(actor));return Ok(Value::Object(o))}
 };
 let mut out=Map::new();for key in ["kind","expectedGeneration","expectedSequence","idempotencyKey"].into_iter().chain(fields.iter().copied()){
  if let Some(v)=raw.get(key){let v=if key=="payload"&&kind!="save_edit"{let mut v=v.clone();if let Some(o)=v.as_object_mut(){o.shift_remove("skills");}ledger::parse("payload",&v).map_err(|_|refusal("invalid_payload"))?}else if key=="rows"{Value::Array(v.as_array().ok_or_else(||refusal("invalid_payload"))?.iter().map(|x|ledger::parse("payload",x)).collect::<ProjectsResult<Vec<_>>>()?)}else{v.clone()};out.insert(key.into(),v);}
 }out.insert("actor".into(),json!(actor));Ok(Value::Object(out))
}
fn intent_hash(intent:&Value)->String{let mut identity=Map::new();for (k,v) in intent.as_object().into_iter().flatten(){if k!="expectedGeneration"&&k!="expectedSequence"{identity.insert(k.clone(),v.clone());}}hash(&Value::Object(identity))}
pub fn apply(ctx:&ProjectsContext,m:&Value,conversation:&str,raw:&Value,owner:&dyn QueueRunOwner)->ProjectsResult<Value>{apply_as(ctx,m,conversation,raw,owner,&ctx.owner_id)}
/// `apply` with the intent's actor named by a server-side settler (the foreign
/// terminal claim settlement settles as the claim's own actor, Node's `actor:`).
pub fn apply_as(ctx:&ProjectsContext,m:&Value,conversation:&str,raw:&Value,owner:&dyn QueueRunOwner,actor:&str)->ProjectsResult<Value>{
    migrate(ctx,m,conversation)?;
    if conversation=="draft-new"{
        let source=normalize(ledger::read(ctx,m,&path(conversation)?)?,m,conversation,&ctx.timestamp()?)?;
        if !source["draftTransfer"].is_null(){finish_transfer(ctx,m)?;return apply_as(ctx,m,conversation,raw,owner,actor);}
        if let Some(target)=committed_target(ctx,m,&source,raw["expectedGeneration"].as_str().unwrap_or(""))?{return apply_as(ctx,m,&target,raw,owner,actor);}
    }
    let relative=path(conversation)?;let now=ctx.timestamp()?;let i=canonical_intent(raw,actor)?;
    let scope=Scope{ctx,manifest:m,conversation_id:conversation};
    let _admission=if ["claim","coalesce","release_claim","clear","retry","promote"].contains(&i["kind"].as_str().unwrap_or("")){Some(owner.admission_guard(&scope)?)}else{None};
    // Asked before the ledger's lock is taken: the answer is another store's.
    let automatic_waits=["claim","coalesce","start_claim","retry","promote"].contains(&i["kind"].as_str().unwrap_or(""))&&owner.holds_automatic(&scope);
    let outcome=update(ctx,m,conversation,&relative,"workspace.edit",|raw|{
        let mut doc=normalize(raw,m,conversation,&now)?;
        if conversation=="draft-new"{if !doc["draftTransfer"].is_null(){return Err(ProjectsError::new(409,"draft_queue_route","").with_details(json!({"target":null})));}if let Some(target)=committed_target(ctx,m,&doc,i["expectedGeneration"].as_str().unwrap_or(""))?{return Err(ProjectsError::new(409,"draft_queue_route","").with_details(json!({"target":target})));}}
        assert_origin(ctx,m,&doc)?;expire(&mut doc,&now);
        let request_hash=intent_hash(&i);
        if let Some(applied)=list(&doc["appliedRequests"]).iter().find(|a|a["idempotencyKey"]==i["idempotencyKey"]){
            let retired=applied["intentKind"]=="claim"&&list(&doc["rows"]).iter().find(|r|r["rowId"]==applied["rowId"]).is_none_or(|r|matches!(state(r),"pending"|"failed"));
            if !retired{if applied["requestSha256"]!=request_hash{return Err(refusal("idempotency_conflict"));}let out=applied_reply(&snapshot(&doc),applied.get("disposition")).1;return Ok((doc,out));}
        }
        if doc["queueGeneration"]!=i["expectedGeneration"]{return Err(refusal("stale_generation"));}if doc["sequence"]!=i["expectedSequence"]{return Err(refusal("stale_sequence"));}
        let kind=i["kind"].as_str().unwrap_or("");let row=list(&doc["rows"]).iter().find(|r|r["rowId"]==i["rowId"]);
        if ["claim","start_claim","rebind_claim","reserve_steer"].contains(&kind)&&row.is_some_and(|r|super::queue_coalesce::payload_blocked(&r["payload"])){return Err(refusal("invalid_payload"));}
        // #184: a deleted conversation never dispatches, whatever its queue says.
        if ["claim","start_claim","rebind_claim"].contains(&kind)&&conversation!="draft-new"&&owner.conversation_deleted(&scope)?{return Err(refusal("conversation_deleted"));}
        if ["claim","start_claim"].contains(&kind)&&doc["dispatchPaused"]==true{return Err(refusal("queue_paused"));}
        // A fold exists only to be claimed next: it needs the claim's proof
        // that no direct run occupies the conversation.
        if kind=="claim"||kind=="coalesce"||kind=="clear"&&list(&doc["rows"]).iter().any(|r|state(r)=="claimed"&&["startedAt","serverRunId","serverRunKind"].iter().all(|k|r["delivery"][*k].is_null())){if owner.occupied(&scope)?{return Err(refusal("conversation_run_active"));}}
        // Check the saved selection before changing ownership and again at claim.
        if matches!(kind, "claim" | "retry" | "promote") && row.is_some_and(|r| !wake_is_current(r, &scope, owner)) {
            return Err(refusal("head_not_claimable"));
        }
        if kind=="start_claim"&&automatic_waits&&row.is_some_and(|r|automatic(r)&&r["delivery"]["serverRunId"].is_null()){return Err(refusal("queue_paused"));}
        if kind=="start_claim"{
            let r=row.ok_or_else(||refusal("claim_not_owned"))?;if !owned(r,&i){return Err(refusal("claim_not_owned"));}let already_bound=!r["delivery"]["startedAt"].is_null()&&r["delivery"]["serverRunId"]==i["serverRunId"]&&r["delivery"]["serverRunKind"]==i["serverRunKind"];if !already_bound&&(i["serverRunKind"]=="agent_loop"||!owner.verify_start_binding(&scope,r,i["serverRunId"].as_str().unwrap_or(""),i["serverRunKind"].as_str().unwrap_or(""))?){return Err(refusal("run_binding_mismatch"));}
        }
        if kind=="rebind_claim"&&row.is_some_and(|r|owned(r,&i)){return Err(refusal("run_rebinding_mismatch"));}
        let run_id=if kind=="cancel_conversation"{i["serverRunId"].as_str()}else{row.and_then(|r|r["delivery"]["serverRunId"].as_str())};
        let run_kind=if kind=="cancel_conversation"{i["serverRunKind"].as_str()}else{row.and_then(|r|r["delivery"]["serverRunKind"].as_str())};
        let status=if ["complete_claim","release_claim","cancel_conversation"].contains(&kind){match(run_id,run_kind){(Some(id),Some(kind))=>owner.run_status(&scope,id,kind)?,_=>Status::Unknown}}else{Status::Unknown};
        let evidence=if kind=="release_claim"&&status==Status::Unknown{match row{Some(r) if owned(r,&i)&&r["delivery"]["serverRunId"]==i["serverRunId"]&&r["delivery"]["leaseExpiresAt"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()).is_none_or(|t|t<=chrono::DateTime::parse_from_rfc3339(&now).unwrap())=>owner.recovery_evidence(&scope,r)?,_=>Evidence::Unknown}}else{Evidence::Unknown};
        let disposition=if kind=="release_claim"&&status==Status::Unknown&&evidence==Evidence::NoLiveRun{row.map(|r|json!({"kind":"claim_settled_unknown","serverRunId":r["delivery"]["serverRunId"],"rowId":r["rowId"],"claimId":r["delivery"]["claimId"],"settledAt":now,"evidence":"no_live_run"}))}else if kind=="cancel_conversation"&&[Status::CancelRequested,Status::Cancelled].contains(&status){Some(json!({"kind":"conversation_cancelled","serverRunId":i["serverRunId"],"removedRowIds":list(&doc["rows"]).iter().map(|r|r["rowId"].clone()).collect::<Vec<_>>()}))}else{None};
        let mut next=reduce_held(&doc,&i,&now,status,evidence,automatic_waits,&mut|prefix|format!("{prefix}_{}",ledger::uuid()))?;unpause_orphan(&mut next);next["sequence"]=bump(&doc["sequence"]);next["updatedAt"]=json!(now);
        let outcome_hash=hash(&json!([next["queueGeneration"],next["sequence"],list(&next["rows"]).iter().map(|r|r["rowId"].clone()).collect::<Vec<_>>() ]));
        let mut receipt=json!({"idempotencyKey":i["idempotencyKey"],"requestSha256":request_hash,"intentKind":kind,"sequence":next["sequence"],"outcomeSha256":outcome_hash,"appliedAt":now});if let Some(row)=i.get("rowId"){receipt["rowId"]=row.clone();}if let Some(d)=&disposition{receipt["disposition"]=d.clone();}
        let mut applied:Vec<Value>=list(&doc["appliedRequests"]).iter().filter(|a|a["idempotencyKey"]!=i["idempotencyKey"]).cloned().collect();applied.push(receipt);if applied.len()>64{applied.drain(..applied.len()-64);}next["appliedRequests"]=json!(applied);
        let out=applied_reply(&snapshot(&next),disposition.as_ref()).1;Ok((next,out))
    });
    let outcome=match outcome{Ok(outcome)=>outcome,Err(error) if error.code=="draft_queue_route"=>{drop(_admission);if let Some(target)=error.details.as_ref().and_then(|d|d["target"].as_str()){return apply_as(ctx,m,target,raw,owner,actor);}finish_transfer(ctx,m)?;return apply_as(ctx,m,conversation,raw,owner,actor);},Err(error)=>return Err(error)};
    if ["complete_claim","release_claim","retry","resume","promote","enqueue","save_edit","cancel_edit","remove"].contains(&raw["kind"].as_str().unwrap_or("")) && outcome["snapshot"]["claims"].as_array().is_some_and(|v|v.is_empty()) && outcome["snapshot"]["rows"].as_array().is_some_and(|v|!v.is_empty()) && outcome["snapshot"]["dispatchPaused"]==false {owner.wake(&scope);}
    // A wait that ended before this Stop answers for nothing after it.
    if raw["kind"]=="pause"{owner.take_ended_hold(&scope);}
    // A Stop with only automatic rows left in line: its hold is remembered, so its end lets them go.
    if outcome["snapshot"]["dispatchPaused"]==true&&only_automatic_waits(&outcome["snapshot"]){owner.holds_automatic(&scope);}
    Ok(outcome)
}
fn assert_origin(ctx:&ProjectsContext,m:&Value,doc:&Value)->ProjectsResult<()> {
    let origin=&doc["materializationOrigin"];if origin.is_null()||origin["committed"]==true{return Ok(());}
    let source=normalize(ledger::read(ctx,m,&path("draft-new")?)?,m,"draft-new",&ctx.timestamp()?)?;
    if !list(&source["draftTransferReceipts"]).iter().any(|r|r["generation"]==origin["generation"]&&r["targetConversationId"]==doc["conversationId"]){return Err(ProjectsError::new(500,"","workspace_prompt_queue_materialization_pending"));}Ok(())
}
fn committed_target(ctx:&ProjectsContext,m:&Value,source:&Value,generation:&str)->ProjectsResult<Option<String>> {
    if let Some(receipt)=list(&source["draftTransferReceipts"]).iter().find(|r|r["generation"]==generation){return Ok(receipt["targetConversationId"].as_str().map(str::to_owned));}
    if source["queueGeneration"]==generation{return Ok(None);}
    let key=format!("{}\0prompt-queue-draft:{generation}",m["id"].as_str().unwrap_or(""));let digest=format!("{:x}",Sha256::digest(key.as_bytes()));let target=format!("cwc_idem_{}",&digest[..48]);
    let doc=normalize(ledger::read(ctx,m,&path(&target)?)?,m,&target,&ctx.timestamp()?)?;
    Ok((doc["materializationOrigin"]["generation"]==generation&&doc["materializationOrigin"]["committed"]==true).then_some(target))
}
fn finish_transfer(ctx:&ProjectsContext,m:&Value)->ProjectsResult<Value>{
    let now=ctx.timestamp()?;
    update(ctx,m,"draft-new",&path("draft-new")?,"workspace.edit",|raw|{
        let mut source=normalize(raw,m,"draft-new",&now)?;let transfer=source["draftTransfer"].clone();if transfer.is_null(){return Ok((source.clone(),source));}
        let id=transfer["targetConversationId"].as_str().ok_or_else(||ProjectsError::new(500,"","workspace_prompt_queue_materialization_target_conflict"))?;
        let mut target=source.clone();target["conversationId"]=json!(id);target["draftTransfer"]=Value::Null;target["draftTransferReceipts"]=json!([]);target["materializationOrigin"]=json!({"sourceConversationId":"draft-new","generation":transfer["generation"],"committed":false});
        for row in list_mut(&mut target["rows"])?{row["materializedConversationId"]=json!(id);}
        update(ctx,m,id,&path(id)?,"workspace.edit",|raw|{
            let existing=normalize(raw,m,id,&now)?;
            if !existing["materializationOrigin"].is_null(){if existing!=target{return Err(ProjectsError::new(500,"","workspace_prompt_queue_materialization_target_conflict"));}return Ok((existing,()));}
            if !list(&existing["rows"]).is_empty()||existing["sequence"]!=0||existing["dispatchPaused"]==true||!list(&existing["appliedRequests"]).is_empty(){return Err(ProjectsError::new(500,"","workspace_prompt_queue_materialization_target_not_empty"));}
            Ok((target,()))
        })?;
        let receipts=list_mut(&mut source["draftTransferReceipts"])?;if receipts.len()>=64{let evicted=receipts.remove(0);let old=name(&evicted["targetConversationId"])?;update(ctx,m,old,&path(old)?,"workspace.edit",|raw|{let mut existing=normalize(raw,m,old,&now)?;if existing["materializationOrigin"]["generation"]!=evicted["generation"]{return Err(ProjectsError::new(500,"","workspace_prompt_queue_materialization_receipt_conflict"));}existing["materializationOrigin"]["committed"]=json!(true);Ok((existing,()))})?;}
        receipts.push(transfer);source["rows"]=json!([]);source["appliedRequests"]=json!([]);source["migration"]=Value::Null;source["dispatchPaused"]=json!(false);source["queueGeneration"]=json!(format!("pqg_{}",ledger::uuid()));source["sequence"]=json!(0);source["draftTransfer"]=Value::Null;
        Ok((source.clone(),source))
    })
}
pub fn read_observed(ctx: &ProjectsContext, m: &Value, conversation: &str, generation: Option<&str>) -> ProjectsResult<Value> {
    read_observed_with_enqueue_receipt(ctx, m, conversation, generation, None).map(|(snapshot, _)| snapshot)
}

/// Looks up the existing receipt and leaves an absent proof inconclusive. An
/// accepted enqueue may have left every visible queue holder, and receipts
/// are retained only for the ledger's bounded window.
pub(super) fn read_observed_with_enqueue_receipt(
    ctx: &ProjectsContext,
    m: &Value,
    conversation: &str,
    generation: Option<&str>,
    enqueue_key: Option<&str>,
) -> ProjectsResult<(Value, Option<u64>)> {
    let doc = read_document(ctx, m, conversation)?;
    let mut out = snapshot(&doc);
    let draft_generation = generation.filter(|_| conversation == "draft-new");
    if let Some(generation) = draft_generation {
        if let Some(target) = committed_target(ctx, m, &doc, generation)? {
            out["draftTransfer"] = json!({"sourceGeneration":generation,"destinationConversationId":target});
            let receipt = if let Some(key) = enqueue_key {
                let target_doc = normalize(ledger::read(ctx, m, &path(&target)?)?, m, &target, &ctx.timestamp()?)?;
                let origin = &target_doc["materializationOrigin"];
                if origin["sourceConversationId"] == "draft-new" && origin["generation"] == generation {
                    enqueue_receipt_sequence(&target_doc, m, key)
                } else {
                    None
                }
            } else {
                None
            };
            return Ok((out, receipt));
        }
        if doc["queueGeneration"] != generation {
            return Ok((out, None));
        }
    }
    let receipt = enqueue_key.and_then(|key| enqueue_receipt_sequence(&doc, m, key));
    Ok((out, receipt))
}

fn enqueue_receipt_sequence(doc: &Value, manifest: &Value, key: &str) -> Option<u64> {
    if doc["workspaceId"] != manifest["id"] {
        return None;
    }
    let head = doc["sequence"].as_u64()?;
    list(&doc["appliedRequests"]).iter()
        .find(|receipt| receipt["intentKind"] == "enqueue" && receipt["idempotencyKey"] == key)
        .and_then(|receipt| receipt["sequence"].as_u64())
        .filter(|sequence| (1..=head).contains(sequence))
}
pub fn materialize_draft(ctx:&ProjectsContext,m:&Value,generation:&str,sequence:u64,owner:&dyn super::ports::DraftConversationOwner)->ProjectsResult<String>{
    migrate(ctx,m,"draft-new")?;let now=ctx.timestamp()?;let mut replay=None;
    let staged=update(ctx,m,"draft-new",&path("draft-new")?,"workspace.edit",|raw|{
        let mut source=normalize(raw,m,"draft-new",&now)?;
        if let Some(target)=committed_target(ctx,m,&source,generation)?{replay=Some(target);return Ok((source.clone(),source));}
        if !source["draftTransfer"].is_null(){if source["draftTransfer"]["generation"]!=generation{return Err(ProjectsError::new(500,"","workspace_prompt_queue_materialization_lineage_mismatch"));}return Ok((source.clone(),source));}
        if source["queueGeneration"]!=generation||source["sequence"]!=sequence{return Err(ProjectsError::new(409,"","workspace_prompt_queue_materialization_stale"));}
        let rows=list(&source["rows"]);if rows.is_empty()||rows.iter().any(|r|state(r)!="pending"){return Err(ProjectsError::new(500,"","workspace_prompt_queue_materialization_requires_pending_rows"));}
        let first=&rows[0]["payload"];let request=super::ports::DraftConversationRequest{idempotency_key:format!("prompt-queue-draft:{generation}"),title:match first["displayBody"].as_str(){Some(v)=>v,None=>name(&first["body"])?}.into(),model_id:first["modelId"].as_str().map(str::to_owned),reasoning_effort:first["reasoningEffort"].as_str().map(str::to_owned),permission_value:first["nativePermission"]["value"].as_str().map(str::to_owned)};
        let target=owner.create(ctx,m,&request)?;source["draftTransfer"]=json!({"generation":generation,"sequence":sequence,"targetConversationId":target});Ok((source.clone(),source))
    })?;
    if let Some(replay)=replay{return Ok(replay);}
    if let Some(receipt)=list(&staged["draftTransferReceipts"]).iter().find(|r|r["generation"]==generation){return Ok(name(&receipt["targetConversationId"])?.into());}
    let source=finish_transfer(ctx,m)?;list(&source["draftTransferReceipts"]).iter().find(|r|r["generation"]==generation).and_then(|r|r["targetConversationId"].as_str()).map(str::to_owned).ok_or_else(||ProjectsError::new(500,"","workspace_prompt_queue_materialization_receipt_missing"))
}

/// Compare the exact durable prompt with the canonical request at native admission.
pub fn verify_run_request_against_payload(row:&Value, request:&Value)->bool {
    let Some(body)=row["body"].as_str() else{return false};
    let expected=match reference_prompt(body,&row["references"]){Some(v)=>v,None=>return false};
    let display=row["displayBody"].as_str().map(crate::projection::js_trim).filter(|s|!s.is_empty()).unwrap_or(body);
    let ids:Vec<Value>=row["attachments"].as_array().into_iter().flatten().filter_map(|a|a["id"].as_str().filter(|s|!s.is_empty()).map(|s|json!(s))).collect();
    let same=|key:&str|request.get(key)==row.get(key);
    let same_nullable=|key:&str|request.get(key).unwrap_or(&Value::Null)==row.get(key).unwrap_or(&Value::Null);
    same("queuePayloadVersion") && same("nativePermission") && request["prompt"]==expected && request["displayPrompt"]==display
        && request["submittedAt"]==row["createdAt"] && request["modelId"]==row["modelId"]
        && ["modelChoice","nativeParameter","executionContext","attachmentBatchId"].iter().all(|k|same_nullable(k))
        && request["mode"]==row["mode"] && (request.get("reasoningEffort").is_none()||request["reasoningEffort"]==row["reasoningEffort"])
        && (row["workspaceRevision"].as_str().is_none_or(str::is_empty)||request["workspaceRevision"]==row["workspaceRevision"])
        && request["attachmentIds"]==json!(ids)
}
fn decode_component(s:&str)->Option<String>{let b=s.as_bytes();let mut out=Vec::new();let mut i=0;while i<b.len(){if b[i]==b'%' {if i+2>=b.len(){return None}let n=std::str::from_utf8(&b[i+1..i+3]).ok()?;out.push(u8::from_str_radix(n,16).ok()?);i+=3;}else{out.push(b[i]);i+=1;}}String::from_utf8(out).ok()}
fn control(s:&str,newline:bool)->bool{s.chars().any(|c|(c as u32<=31||c=='\u{7f}')&&!(newline&&c=='\n'))}
fn span(s:&str)->Option<(u64,u64)>{let (a,b)=s.split_once('-')?;if a.is_empty()||b.is_empty()||!a.bytes().all(|b|b.is_ascii_digit())||!b.bytes().all(|b|b.is_ascii_digit()){return None}let a=a.parse::<u64>().ok()?;let b=b.parse::<u64>().ok()?;if a>9_007_199_254_740_991||b>9_007_199_254_740_991||b<a{return None}Some((a,b))}
pub(crate) fn reference_prompt(body:&str,refs:&Value)->Option<String>{
    let Some(refs)=refs.as_array() else {return if refs.is_null(){Some(body.into())}else{None}};if refs.is_empty(){return Some(body.into())}
    let mut lines=vec!["Referenced context:".to_owned()];
    for (index,v) in refs.iter().enumerate(){let raw=v.as_str()?.trim();if raw.is_empty()||control(raw,false){return None}let (scheme,rest)=raw.split_once("://")?;if scheme.is_empty(){return None}let (identity,query)=rest.split_once('?').unwrap_or((rest,""));let mut q=std::collections::BTreeMap::new();if !query.is_empty(){for pair in query.split('&'){let (k,v)=pair.split_once('=')?;if k.is_empty()||q.insert(k,v).is_some(){return None}}}
        let ord=index+1;let id=decode_component(identity)?;
        match scheme.to_lowercase().as_str(){
            "file"=>{let replaced=id.replace('\\',"/");let path=regex::Regex::new("/{2,}").unwrap().replace_all(&replaced,"/").into_owned();if path.is_empty()||control(&path,false)||path.split('/').any(|s|s==".."){return None}let suffix=if let Some(v)=q.get("lines"){let (a,b)=span(v)?;if a<1{return None}format!(" lines {a}-{b}")}else{String::new()};lines.push(format!("{ord}. file {path}{suffix}"));},
            "thread"=>{if id.is_empty()||control(&id,false){return None}lines.push(format!("{ord}. thread {id}"));},
            "attachment"=>{let name=decode_component(q.get("name")?)?;if id.is_empty()||name.is_empty()||control(&id,false)||control(&name,false){return None}lines.push(format!("{ord}. attachment {name} id={id}"));},
            "quote"=>{let (a,b)=span(q.get("range")?)?;let text=decode_component(q.get("text")?)?;if id.is_empty()||control(&id,false)||a==b||text.is_empty()||control(&text,true)||q.get("truncated").is_some_and(|v|*v!="1"){return None}lines.push(format!("{ord}. quote from message {id} (chars {a}-{b}):"));for line in text.split('\n'){lines.push(format!("   > {line}"));}if q.contains_key("truncated"){lines.push("   > ...".into());}},
            _=>return None,
        }
    }
    let context=lines.join("\n");let trimmed=crate::projection::js_trim(body);Some(if trimmed.is_empty(){context}else{format!("{trimmed}\n\n{context}")})
}

/// Ș1 (28 nov): a queue document that is not what the code expects (an array
/// that is a word, a number that is text) is refused or read as empty; the
/// engine never crashes on it.
#[cfg(test)]
mod s1_damaged_document_tests {
    use super::*;
    fn damaged() -> Vec<Value> {
        vec![
            json!({"rows":"not a list","appliedRequests":7,"sequence":"x","conversationId":"c1","queueGeneration":"pqg_1"}),
            json!({"rows":[{"rowId":"pqr_a","revision":"one","delivery":{"state":"pending"},"payload":{"body":5,"modelId":null}}],"appliedRequests":[],"sequence":0,"conversationId":7,"queueGeneration":"pqg_1"}),
        ]
    }
    #[test]
    fn s1_a_damaged_queue_document_never_crashes_the_snapshot() {
        for doc in damaged() {
            let shown = std::panic::catch_unwind(|| snapshot(&doc));
            assert!(shown.is_ok(), "snapshot crashed on {doc}");
        }
    }
    #[test]
    fn s1_a_damaged_queue_document_never_crashes_an_intent() {
        for doc in damaged() {
            for kind in ["clear", "remove", "edit", "claim", "pause", "import"] {
                let intent = json!({"kind":kind,"rowId":"pqr_a","expectedRowRevision":1,"source":[{"body":"x"}],"actor":"t"});
                let outcome = std::panic::catch_unwind(|| {
                    let mut ids = |p: &str| format!("{p}_1");
                    reduce(&doc, &intent, "2026-11-28T00:00:00.000Z", Status::Unknown, Evidence::Unknown, &mut ids).map(|_| ())
                });
                assert!(outcome.is_ok(), "intent {kind} crashed on {doc}");
            }
        }
    }
    #[test]
    fn s1_a_damaged_queue_document_never_crashes_the_orphan_release() {
        for mut doc in damaged() {
            let outcome = std::panic::catch_unwind(move || { unpause_orphan(&mut doc); expire(&mut doc, "2026-11-28T00:00:00.000Z"); });
            assert!(outcome.is_ok(), "orphan release crashed");
        }
    }
}
