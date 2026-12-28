//! Eleven in-process workspace adapters. Ingress supplies the authenticated context.
use codevalanche_projects::{ProjectsContext,ProjectsError,ProjectsResult,registry,http::NativeResponse};
use serde_json::{json,Value};
use std::{collections::BTreeMap,sync::{Arc,Mutex,atomic::AtomicBool},time::Instant};
use super::{ports::*,ledger,history,tools,review,queue,coordination,turns,undo};
use crate::runtime::queue_tick_ports::DispatchSession;

pub mod activity_display;
pub(crate) mod prompt_queue;
pub(crate) const INVALID_INTENT: &str = "Invalid prompt queue intent.";
use crate::http::runs::prompt_queue::{intent as queue_intent, read as queue_read};

mod browser_reply;

const BROWSER_TAB_HOLD: &str = "hold";
const BROWSER_TAB_RELEASE: &str = "release";

#[derive(Clone,Debug)]
pub enum BodyState{Absent,Json(Value),Malformed}
impl BodyState{fn value(&self)->&Value{match self{Self::Json(v)=>v,_=>&Value::Null}}}
pub struct WorkspaceRequest{
    pub method:String,pub workspace_id:String,pub conversation_id:Option<String>,pub tail:String,
    pub query:BTreeMap<String,String>,pub body:BodyState,pub cancelled:Arc<AtomicBool>,
}
pub struct WorkspaceRuntime{pub services:WorkspaceServices,rate_per_minute:u32,buckets:Mutex<BTreeMap<String,(f64,Instant)>>,queue_session:Option<Arc<dyn DispatchSession>>}
impl WorkspaceRuntime{
    pub fn new(services:WorkspaceServices)->Self{Self::with_tool_rate(services,60)}
    pub fn with_tool_rate(services:WorkspaceServices,rate_per_minute:u32)->Self{Self{services,rate_per_minute,buckets:Mutex::new(BTreeMap::new()),queue_session:None}}
    pub fn with_queue_session(mut self, session: Arc<dyn DispatchSession>) -> Self {
        self.queue_session = Some(session);
        self
    }
    fn present_queue(&self, ctx: &ProjectsContext, manifest: &Value, snapshot: &mut Value) {
        let conversation = snapshot["conversationId"].as_str().unwrap_or("").to_owned();
        if queue::has_automatic(snapshot) && self.services.queue.holds_automatic(&Scope { ctx, manifest, conversation_id: &conversation }) {
            queue::hold_automatic(snapshot);
        }
        let expired = self.queue_session.as_ref().and_then(|session| session.refusal(ctx))
            == Some(super::queue_tick::SESSION_EXPIRED_REFUSAL);
        queue::present_sign_in_wait(snapshot, expired);
    }
    fn limit(&self,ctx:&ProjectsContext)->Option<NativeResponse>{
        let key=format!("{}:{}",ctx.tenant_id,ctx.owner_id);let mut buckets=self.buckets.lock().unwrap_or_else(|e|e.into_inner());let now=Instant::now();let cap=self.rate_per_minute as f64;let bucket=buckets.entry(key).or_insert((cap,now));let tokens=(bucket.0+now.duration_since(bucket.1).as_secs_f64()*cap/60.0).min(cap);bucket.1=now;
        if tokens>=1.0{bucket.0=tokens-1.0;None}else{bucket.0=tokens;let wait=if cap>0.0{((1.0-tokens)*60.0/cap).ceil() as u64}else{60};let mut reply=NativeResponse::json(429,json!({"ok":false,"error":"rate_limit_exceeded","errorInfo":{"code":"rate_limit_exceeded","area":"limits","messageKey":"errors.limits.exceeded","retryable":true},"rateLimit":{"class":"tool-invoke","limit":self.rate_per_minute,"retryAfterSeconds":wait}}));reply.headers.insert("retry-after".into(),wait.to_string());reply.headers.insert("x-ratelimit-limit".into(),self.rate_per_minute.to_string());reply.headers.insert("x-ratelimit-remaining".into(),"0".into());let reset=chrono::DateTime::parse_from_rfc3339(&ctx.now).map(|t|t.timestamp_millis()).unwrap_or(0)+wait as i64*1000;reply.headers.insert("x-ratelimit-reset".into(),((reset+999)/1000).to_string());Some(reply)}
    }
    pub fn dispatch(&self,ctx:&ProjectsContext,req:WorkspaceRequest)->NativeResponse{
        let browser=req.tail=="browser-agent";let result=self.handle(ctx,&req);let mut response=match result{Ok(v)=>v,Err(e)=>{
            if e.code=="prompt_queue_refusal"{queue_intent::refused(e.status, &e.message)}else{let mut body = if req.method == "GET" && req.tail.trim_matches('/') == "agent-coordination" {
                codevalanche_projects::http::refusal(e.message)
            } else { json!({"ok":false,"error":e.message}) };
            if let Some(Value::Object(details))=e.details{for(k,v)in details{body[&k]=v;}}NativeResponse::json(e.status,body)}
        }};if browser{response.headers.insert("cache-control".into(),"no-store".into());}response
    }
    fn handle(&self,ctx:&ProjectsContext,req:&WorkspaceRequest)->ProjectsResult<NativeResponse>{
        let method=req.method.as_str();let read=method=="GET";let tail=req.tail.trim_matches('/');
        let action=match(tail,method){("activity/computer-use","GET")=>"workspace.preview",("agent-tools","POST")=>"tool.invoke",("agent-coordination","POST")=>"agent.run",(_,"GET")=>"workspace.read",(_,"POST")=>"workspace.edit",_=>return Ok(NativeResponse::json(405,json!({"ok":false,"error":"Method not allowed"})))};
        let known=["activity/computer-use","agent-tools","agent-coordination","agent-turns","agent-undo","ai-review-decisions","browser-agent","harness-turn",prompt_queue::TAIL];
        if !known.contains(&tail){return Ok(NativeResponse::json(404,json!({"ok":false,"error":"Not found"})));}
        if method=="POST"&&tail=="harness-turn"{return Ok(NativeResponse::json(405,json!({"ok":false,"error":"Method not allowed"})));}
        let hint=registry::read_manifest_raw(ctx,&req.workspace_id)?;ctx.authorize_workspace(&hint,action)?;
        let m=registry::get(ctx,&req.workspace_id)?;ctx.authorize_workspace(&m,action)?;ctx.root(&m)?;ctx.metadata_root(&m)?;
        let body=req.body.value();let query=|key:&str|req.query.get(key).map(String::as_str);
        // `withSession`'s door: a request naming a PURGED conversation (the query's, else a JSON body's) is a 404 before any handler.
        if let Some(named)=query("conversationId").filter(|s|!s.is_empty()).or_else(||(!read).then(||body["conversationId"].as_str()).flatten().filter(|s|!s.is_empty())){self.services.conversations.assert_not_purged(ctx,&m,named)?;}
        match tail{
            "agent-tools"=>{
                if read{return Ok(NativeResponse::json(200,json!({"ok":true,"workspaceId":req.workspace_id,"manifest":tools::manifest(&ctx.timestamp()?,true),"history":history::read(ctx,&m)?})));}
                if let Some(limit)=self.limit(ctx){return Ok(limit);}
                let name=body["toolName"].as_str().ok_or_else(||invalid("Invalid workspace agent tool invocation"))?;
                let decision=tools::public_decision(name).map_err(|_|invalid("Invalid workspace agent tool invocation"))?;
                if body.get("input").is_some_and(|v|!v.is_object()){return Err(invalid("Invalid workspace agent tool invocation"));}
                if decision["allowed"]!=true{return Ok(NativeResponse::json(409,json!({"ok":false,"error":decision["code"],"message":decision["message"]})));}
                let result=tools::invoke(ctx,&m,name,&body.get("input").cloned().unwrap_or_else(||json!({})))?;Ok(NativeResponse::json(200,json!({"ok":true,"result":result})))
            },
            "ai-review-decisions"=>if read {
                crate::http::review_reply::list(&review::read(ctx,&m)?)
            } else {
                let (status, decision) = review::write(ctx,&m,body)?;
                crate::http::review_reply::saved(status, &decision)
            },
            "agent-coordination"=>if read{Ok(NativeResponse::json(200,coordination::inspect(ctx,&m,query("workspaceRevision"),query("selectedPath"))?))}else{coordination::record(ctx,&m,body).map(|v|NativeResponse::json(200,v)).map_err(|mut e|{if e.details.is_some(){e.status=400;e.message="Invalid workspace agent coordination recovery request".into();}e})},
            "agent-turns" if !read&&*body==json!({"action":"prepare"})=>turns::prepare(ctx,&m,self.services.turns.clone()),
            "agent-turns"=>turns::handle(ctx,&m,self.services.turns.as_ref(),method,query("runId"),query("view"),body),
            "agent-undo"=>if read{undo::inspect(ctx,&m,query("runId"))}else{let empty=json!({});undo::handle(ctx,&m,if matches!(req.body,BodyState::Malformed|BodyState::Absent){&empty}else{body})},
            "harness-turn"=>{
                let id=self.services.conversations.canonical_id(ctx,&m,req.conversation_id.as_deref().unwrap_or(""),false)?;
                let scope=Scope{ctx,manifest:&m,conversation_id:&id};let mut answer=self.services.harness.retained(&scope)?;let mut dropped=None;
                // S37-04 (R13 A): this GET only reads. `dropped` reports nothing while a kept actor exists; when it reports
                // nothing the state may have changed since the first read (a turn's answer kept its CLI), so read it again.
                if !answer.kept{dropped=self.services.harness.dropped(&scope)?;if dropped.is_none(){answer=self.services.harness.retained(&scope)?;}}
                Ok(crate::http::workspace_reads::discovery(answer, dropped))
            },
            "activity/computer-use"=>{
                if read {
                    let display = activity_display::ActivityDisplay {
                        ok: true,
                        session: self.services.computer.session(ctx, &m)?,
                    };
                    return Ok(NativeResponse::json(200, json!(display)));
                }
                let action=body["action"].as_str().unwrap_or("");let key=if action=="stop"{"sessionId"}else{"nonce"};
                if !["stop","allow_once","allow_always","deny"].contains(&action)||body[key].as_str().is_none_or(|s|s.is_empty()||codevalanche_ai_connections::zod_len(s)>256){return Ok(NativeResponse::json(400,json!({"ok":false,"error":"computer_use_decision_invalid"})));}
                ledger::fresh(ctx,&m,"workspace.edit")?;
                let result=if action=="stop"{self.services.computer.stop(ctx,&m,body[key].as_str().unwrap())}else{self.services.computer.decide(ctx,&m,body[key].as_str().unwrap(),match action{"allow_once"=>ComputerDecision::AllowOnce,"allow_always"=>ComputerDecision::AllowAlways,_=>ComputerDecision::Deny})};
                match result{Ok(body)=>Ok(NativeResponse::json(200,body)),Err(e)=>{let unavailable=e.code=="computer_use_authority_unavailable";let code=if unavailable{"computer_use_authority_unavailable"}else if regex::Regex::new("^computer_use_[a-z0-9_]+$").unwrap().is_match(&e.message){&e.message}else{"computer_use_decision_failed"};Ok(NativeResponse::json(if unavailable{503}else{409},json!({"ok":false,"error":code})))}}
            },
            "browser-agent"=>{
                let client=if read{query("clientId")}else{body["clientId"].as_str()};
                if client.is_none_or(|s|!identity(s))||read&&query("waitMs").is_some_and(|s|codevalanche_ai_connections::zod_len(s)>16){return Ok(NativeResponse::json(400,json!({"ok":false,"error":"browser_client_id_invalid"})));}
                let client=client.unwrap();let owner=&self.services.browser;
                if read{let wait=query("waitMs").filter(|s|!s.is_empty()&&s.len()<=9&&s.bytes().all(|b|b.is_ascii_digit())).and_then(|v|v.parse::<u64>().ok()).unwrap_or(0).min(25000);let mut reply=match owner.wait_commands(ctx,&m,client,wait,&req.cancelled)?{Some(commands)=>NativeResponse::json(200,json!(browser_reply::BrowserList { ok: true, commands })),None=>NativeResponse::json(409,json!({"ok":false,"error":"browser_client_unregistered"}))};
                    // n10 H3.3: a read that may wait is held on purpose, never "slow".
                    if wait>0{reply.mark_held();}return Ok(reply);}
                ledger::fresh(ctx,&m,"workspace.edit")?;
                match body["action"].as_str().unwrap_or(""){
                    "register"=>{owner.register(ctx,&m,client,body["screenshotSupported"]==true)?;Ok(NativeResponse::json(200,browser_reply::ack(true)))},
                    "unregister"=>{owner.unregister(ctx,&m,client)?;Ok(NativeResponse::json(200,browser_reply::ack(true)))},
                    action@(BROWSER_TAB_HOLD|BROWSER_TAB_RELEASE)=>{let Some(tab)=body["tabId"].as_str().filter(|tab|!tab.is_empty()&&tab.len()<=256) else{return Ok(NativeResponse::json(400,json!({"ok":false,"error":"browser_command_id_invalid"})));};let ok=owner.hold(ctx,&m,client,tab,action==BROWSER_TAB_HOLD)?;Ok(NativeResponse::json(if ok{200}else{409},browser_reply::ack(ok)))},
                    "begin"=>{if !body["commandId"].as_str().is_some_and(identity){return Ok(NativeResponse::json(400,json!({"ok":false,"error":"browser_command_id_invalid"})));}let ok=owner.begin(ctx,&m,client,body["commandId"].as_str().unwrap())?;Ok(NativeResponse::json(if ok{200}else{409},browser_reply::ack(ok)))},
                    "complete"=>{
                        let response=&body["response"];
                        if !body["commandId"].as_str().is_some_and(identity)||!response["ok"].is_boolean()||response.get("result").is_some_and(|v|!v.is_null()&&!v.is_object())||response.get("error").is_some_and(|v|!v.is_null()&&!v.is_string()){return Ok(NativeResponse::json(400,json!({"ok":false,"error":"browser_result_invalid"})));}
                        let mut result=json!({"ok":response["ok"]});if response["result"].is_object(){result["result"]=response["result"].clone();}if let Some(s)=response["error"].as_str(){result["error"]=json!(s.chars().take(20_000).collect::<String>());}if let Some(v)=response.get("screenshot"){result["screenshot"]=v.clone();}
                        let ok=owner.complete(ctx,&m,client,body["commandId"].as_str().unwrap(),&result)?;Ok(NativeResponse::json(if ok{200}else{409},browser_reply::ack(ok)))
                    },
                    _=>Ok(NativeResponse::json(400,json!({"ok":false,"error":"browser_result_invalid"}))),
                }
            },
            prompt_queue::TAIL=>{
                if read {
                    let generation = query("observedGeneration");
                    if generation.is_some_and(|value| !prompt_queue::valid_generation(value)) {
                        return Ok(queue_read::invalid(Some(prompt_queue::INVALID_GENERATION)));
                    }
                    let key = query("enqueueReceiptKey");
                    if key.is_some_and(|key| !prompt_queue::valid_receipt(key)) {
                        return Ok(queue_read::invalid(None));
                    }
                    let id = self.services.conversations.canonical_id(ctx, &m, query("conversationId").unwrap_or(""), false)?;
                    if key.is_some() && id == "draft-new" && generation.is_none() {
                        return Ok(queue_read::invalid(Some(prompt_queue::INVALID_GENERATION)));
                    }
                    let (mut snapshot, receipt) = queue::read_observed_with_enqueue_receipt(ctx, &m, &id, generation, key)?;
                    self.present_queue(ctx, &m, &mut snapshot);
                    if key.is_some() {
                        if let Some(target) = snapshot["draftTransfer"]["destinationConversationId"].as_str() {
                            self.services.conversations.assert_not_purged(ctx, &m, target)?;
                        }
                    }
                    Ok(queue_read::success(&snapshot, key.map(|_| receipt)))
                } else {
                    validate_intent(body)?;
                    let id = self.services.conversations.canonical_id(ctx, &m, body["conversationId"].as_str().unwrap_or(""), true)?;
                    // The screen may still see the turn that failed as working, and take it for a
                    // new one: what waits behind the failure goes on only after the person's own.
                    if body["kind"] == "resume" && body["onlyIfPausedFor"] == queue::PAUSE_PREVIOUS_FAILED
                        && !super::queue_tick::own_turn_since_hold(m["id"].as_str().unwrap_or(""), &id)
                    {
                        return Err(queue::refusal("pause_reason_changed"));
                    }
                    let mut applied = queue::apply(ctx, &m, &id, body, self.services.queue.as_ref())?;
                    if applied["snapshot"].is_object() {
                        self.present_queue(ctx, &m, &mut applied["snapshot"]);
                    }
                    Ok(NativeResponse::json(queue_intent::SUCCESS, applied))
                }
            },
            _=>unreachable!(),
        }
    }
}
fn identity(s:&str)->bool{!s.is_empty()&&s.len()<=128&&s.bytes().all(|b|b.is_ascii_alphanumeric()||b"_-".contains(&b))}
fn invalid(message:&str)->ProjectsError{ProjectsError::new(400,"",message).with_details(json!({"issues":[{"code":"custom","path":[],"message":message}]}))}
fn validate_intent(body:&Value)->ProjectsResult<()>{
    let fail=||invalid(INVALID_INTENT);let kind=body["kind"].as_str().ok_or_else(fail)?;
    let mut allowed=vec!["kind","conversationId","expectedGeneration","expectedSequence","idempotencyKey"];
    let extra=prompt_queue::intent_fields(kind).ok_or_else(fail)?;allowed.extend(extra);
    let object=body.as_object().ok_or_else(fail)?;if object.keys().any(|k|!allowed.contains(&k.as_str())){return Err(fail());}
    for key in allowed.iter().filter(|k|!["expectedSequence","targetIndex","expectedRowRevision","payload","rows","kind"].contains(k)){
        if kind=="release_claim"&&*key=="serverRunId"&&!object.contains_key(*key){continue;}
        // 1.1.70 review #14: a resume that holds only for the pause it answers.
        if kind=="resume"&&*key=="onlyIfPausedFor"&&!object.contains_key(*key){continue;}
        let max=if ["conversationId","expectedGeneration","rowId"].contains(key){prompt_queue::SHORT_ID}else if ["pausedRunId","resumeAttemptId"].contains(key){prompt_queue::RESUME_ID}else{prompt_queue::ID};
        if body[*key].as_str().is_none_or(|s|s.is_empty()||codevalanche_ai_connections::zod_len(s)>max){return Err(fail());}
    }
    if body["expectedSequence"].as_u64().is_none_or(|v|v>prompt_queue::SEQUENCE)||(matches!(kind,"begin_edit"|"save_edit"|"cancel_edit"|"edit")||object.contains_key("expectedRowRevision"))&&body["expectedRowRevision"].as_u64().is_none_or(|v|v==0)||kind=="move"&&body["targetIndex"].as_u64().is_none(){return Err(fail());}
    if kind=="save_edit" && body["payload"].as_str().is_none_or(|s|s.trim().is_empty()||codevalanche_ai_connections::zod_len(s)>prompt_queue::EDIT_SCALARS){return Err(fail());}
    if ["enqueue","edit"].contains(&kind){let mut value=body["payload"].clone();if let Some(o)=value.as_object_mut(){o.remove("skills");}if !queue::valid_payload_schema(&value){return Err(fail());}}
    if kind=="import_legacy"&&body["rows"].as_array().is_none_or(|rows|rows.is_empty()||rows.len()>prompt_queue::LEGACY_ROWS||rows.iter().any(|v|!queue::valid_payload_schema(v))){return Err(fail());}
    if kind=="rebind_claim"&&body["serverRunKind"]!="agent_loop"{return Err(fail());}
    if kind=="enqueue"&&!["front","back"].contains(&body["priority"].as_str().unwrap_or(""))||object.contains_key("serverRunKind")&&!["desktop_agent","agent_loop"].contains(&body["serverRunKind"].as_str().unwrap_or("")){return Err(fail());}
    Ok(())
}
