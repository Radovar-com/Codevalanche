//! Exact-diff review decisions and optimistic comment revision chains.
use codevalanche_projects::{files, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json,Value};
use super::ledger;
pub(crate) const INVALID: &str = "Invalid AI review decisions document.";
const PATH:&str=".creator/ai-review-decisions.json";
fn invalid(message:&str)->ProjectsError{ProjectsError::new(400,"",message).with_details(json!({"issues":[{"code":"custom","path":[],"message":message}]}))}
fn refined(entry:Value)->ProjectsResult<Value>{
    let value=ledger::parse("review",&entry)?;
    if value["scope"]=="hunk" && (value["hunkId"].is_null()||value["diffSha256"].is_null()||!value["operationId"].is_null()) {return Err(invalid("Invalid AI review decision."));}
    if value["scope"]!="hunk"&&!value["hunkId"].is_null(){return Err(invalid("Invalid AI review decision."));}
    if value["kind"]=="comment" {if value["scope"]!="hunk"||!value["decision"].is_null()|| (value["deleted"]!=true&&value["comment"].as_str().unwrap_or("").trim().is_empty()){return Err(invalid("Invalid AI review comment."));}}
    else if value["decision"].is_null()||!value["comment"].is_null(){return Err(invalid("Invalid AI review decision."));}
    Ok(value)
}
fn entries(raw:Option<Value>)->ProjectsResult<Vec<Value>>{
    let Some(raw)=raw else{return Ok(vec![])};
    if raw["version"]!=1||!raw["workspaceId"].is_string()||!raw["updatedAt"].is_string(){return Err(ProjectsError::new(500,"",INVALID));}
    raw["decisions"].as_array().ok_or_else(||ProjectsError::new(500,"",INVALID))?.iter().cloned().map(refined).collect()
}
pub fn read(ctx:&ProjectsContext,m:&Value)->ProjectsResult<Value>{Ok(json!(entries(ledger::read(ctx,m,PATH)?)?))}
fn latest<'a>(entries:&'a[Value],id:&str)->Option<&'a Value>{entries.iter().filter(|e|e["kind"]=="comment" && e["commentId"].as_str().or_else(||e["id"].as_str())==Some(id)).max_by_key(|e|e["revision"].as_u64().unwrap_or(1))}
fn key(e:&Value)->String{if e["kind"]=="comment"{format!("comment:{}",e["id"])}else{format!("{}:{}:{}:{}:{}",e["runId"].as_str().unwrap_or(""),e["path"].as_str().unwrap_or(""),e["scope"].as_str().unwrap_or("file"),e["hunkId"].as_str().or_else(||e["operationId"].as_str()).unwrap_or("file"),e["diffSha256"].as_str().unwrap_or("legacy"))}}
pub fn write(ctx:&ProjectsContext,m:&Value,body:&Value)->ProjectsResult<(u16,Value)>{
    let object=body.as_object().ok_or_else(||invalid("Invalid request body"))?;
    let comment=body["kind"]=="comment";let revision=comment && ["edit","delete"].contains(&body["op"].as_str().unwrap_or(""));
    let allowed:&[&str]=if revision{if body["op"]=="delete"{&["kind","op","commentId","expectedRevision"]}else{&["kind","op","commentId","expectedRevision","comment"]}}else if comment{&["kind","runId","path","scope","hunkId","diffSha256","comment"]}else{&["runId","path","decision","scope","operationId","hunkId","diffSha256","reason"]};
    let message=if comment{"Invalid AI review comment."}else{"Invalid AI review decision."};
    if object.keys().any(|k|!allowed.contains(&k.as_str())){return Err(invalid(message));}
    if revision && (body["commentId"].as_str().is_none_or(str::is_empty)||body["expectedRevision"].as_u64().is_none_or(|r|r==0)){return Err(invalid(message));}
    if !revision && (body["runId"].as_str().is_none_or(|s|s.is_empty()||codevalanche_ai_connections::zod_len(s)>160)||body["path"].as_str().is_none_or(|s|s.is_empty()||codevalanche_ai_connections::zod_len(s)>260)){return Err(invalid(message));}
    let text=if comment && body["op"]!="delete"{let text=body["comment"].as_str().filter(|s|!s.is_empty()&&codevalanche_ai_connections::zod_len(s)<=2000).ok_or_else(||invalid(message))?;Some(codevalanche_agent_process::redaction::owner(text,&[]).trim().to_owned())}else{None};
    if text.as_deref()==Some(""){return Err(invalid(message));}
    let created=ctx.timestamp()?;
    let entry=ledger::update(ctx,m,PATH,"workspace.edit",|raw|{
        let mut values=entries(raw)?;
        let id=format!("{}_{}",if comment{"cwarc"}else{"cward"},ledger::uuid());
        let mut e=if revision {
            let thread=body["commentId"].as_str().unwrap();
            let prior=latest(&values,thread).ok_or_else(||ProjectsError::new(404,"",format!("Review comment not found: {thread}")))?;
            if prior["deleted"]==true{return Err(ProjectsError::new(409,"","This review comment was deleted; it cannot be revised."));}
            if prior["revision"]!=body["expectedRevision"]{return Err(ProjectsError::new(409,"",format!("Stale comment revision: expected {}, current is {}.",body["expectedRevision"],prior["revision"])));}
            let mut e=prior.clone();e["id"]=json!(id);e["commentId"]=json!(thread);e["revision"]=json!(prior["revision"].as_u64().unwrap_or(1)+1);e["deleted"]=json!(body["op"]=="delete");e
        }else{
            let path=body["path"].as_str().unwrap().trim().replace('\\',"/");
            if codevalanche_projects::files::tree::readable(&path).is_err(){return Err(ProjectsError::new(500,"","AI review decision path must be a workspace file path."));}
            json!({"id":id,"workspaceId":m["id"],"runId":body["runId"],"path":path,"kind":if comment{"comment"}else{"decision"},"decision":if comment{Value::Null}else{body["decision"].clone()},"commentId":if comment{json!(id)}else{Value::Null},"revision":1,"deleted":false,"scope":body.get("scope").cloned().unwrap_or_else(||json!("file")),"operationId":body.get("operationId").cloned().unwrap_or(Value::Null),"hunkId":body.get("hunkId").cloned().unwrap_or(Value::Null),"diffSha256":body.get("diffSha256").cloned().unwrap_or(Value::Null),"reason":body.get("reason").cloned().unwrap_or(Value::Null)})
        };
        e["createdAt"]=json!(created);e["comment"]=text.as_ref().map_or(Value::Null,|v|json!(v));
        if e["reason"]==""{e["reason"]=Value::Null;}
        e=refined(e).map_err(|_|invalid(message))?;
        if comment&&!revision {
            let threads:std::collections::BTreeSet<&str>=values.iter().filter(|v|v["kind"]=="comment").filter_map(|v|v["commentId"].as_str().or_else(||v["id"].as_str())).collect();
            let count=threads.into_iter().filter_map(|id|latest(&values,id)).filter(|v|v["deleted"]!=true&&["runId","path","hunkId","diffSha256"].iter().all(|k|v[*k]==e[*k])).count();
            if count>=20{return Err(ProjectsError::new(422,"","Hunk comments are bounded to 20 active threads per hunk."));}
        }
        let target=key(&e);values.retain(|v|key(v)!=target);values.push(e.clone());if values.len()>500{values.drain(..values.len()-500);}
        Ok((json!({"version":1,"workspaceId":m["id"],"decisions":values,"updatedAt":created}),e))
    })?;
    if !revision {
        let summary=if comment{format!("AI review comment on {} hunk {} for run {} at diff {}.",entry["path"].as_str().unwrap(),&entry["hunkId"].as_str().unwrap()[29..],entry["runId"].as_str().unwrap(),&entry["diffSha256"].as_str().unwrap()[..12])}else{format!("AI review {} {} {}{} for run {}{}.",entry["decision"].as_str().unwrap(),entry["scope"].as_str().unwrap(),entry["path"].as_str().unwrap(),entry["hunkId"].as_str().map(|h|format!(" hunk {}",&h[h.len()-8..])).unwrap_or_default(),entry["runId"].as_str().unwrap(),entry["diffSha256"].as_str().map(|h|format!(" at diff {}",&h[..12])).unwrap_or_default())};
        let _=files::record_activity(ctx,m,"agent_tool","user",&summary,&[],entry["runId"].as_str(),&created,Some(if comment{json!({"aiReviewComment":entry})}else{json!({"aiReviewDecision":entry})}));
    }
    Ok((if revision{200}else{201},entry))
}
