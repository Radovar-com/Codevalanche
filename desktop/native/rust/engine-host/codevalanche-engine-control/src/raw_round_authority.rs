//! Round-only adapter for existing raw routes; legacy dispatch stays unchanged.
use super::*;
use std::sync::atomic::{AtomicBool,Ordering};

pub(crate) fn supports_path(path:&str)->bool{matches!(path,"/v1/chat/completions"|"/api/chat")}
pub(crate) fn should_handle(request:&tiny_http::Request)->bool{
    request.method().as_str()=="POST"&&supports_path(request.url().split('?').next().unwrap_or(""))
        &&crate::round_rpc::request_authority::has_headers(request)
}
pub(super) struct Admitted {
    pub port:u16,pub token:String,pub body:Value,pub id:String,pub lease:RequestLease,pub flag:Arc<AtomicBool>,pub native:bool,
}
pub(super) fn error(code:&str,message:&str)->Value{
    json!({"error":{"type":"engine_error","code":code,"message":message}})
}
pub(super) fn refuse(request:tiny_http::Request,status:u16,code:&str,message:&str){
    crate::respond_json_error(request,status,code,&error(code,message));
}
pub(super) fn error_for(native:bool,code:&str,message:&str)->Value{
    if native{json!({"error":code,"detail":message,"done":true})}else{error(code,message)}
}
fn refuse_for(request:tiny_http::Request,native:bool,status:u16,code:&str,message:&str){
    crate::respond_json_error(request,status,code,&error_for(native,code,message));
}
pub(super) fn refuse_native_upstream(request:tiny_http::Request,failure:UpstreamFailure){
    if failure.detail=="round_request_cancelled"{refuse_for(request,true,409,"round_request_cancelled","The round was released.");return;}
    if let Some(overflow)=read_context_window_exceeded(&failure){
        crate::respond_json_error(request,400,crate::CONTEXT_WINDOW_EXCEEDED_CODE,&json!({"error":crate::CONTEXT_WINDOW_EXCEEDED_CODE,
            "done":true,"requestedTokens":overflow.requested_tokens,"effectiveContextTokens":overflow.effective_tokens}));return;
    }
    if let Some(busy)=read_retryable_refusal(&failure){
        crate::respond_json_error(request,busy.status,&busy.code,&json!({"error":busy.code,"detail":busy.message(),"done":true,
            "retryable":true,"retryAfterMs":busy.retry_after_ms}));return;
    }
    refuse_for(request,true,502,"upstream_error",&failure.detail);
}
fn has_tool_value(value:&Value)->bool{!value.is_null()&&value.as_array().is_none_or(|values|!values.is_empty())}
pub(super) fn unrepresentable_native_output(document:&Value)->bool{
    document.get("choices").and_then(Value::as_array).is_some_and(|choices|choices.len()>1||choices.iter().any(|choice|{
        matches!(choice.get("finish_reason").and_then(Value::as_str),Some("tool_calls"|"function_call"))||["message","delta"].iter().any(|key|
            choice.get(*key).is_some_and(|message|["tool_calls","function_call"].iter().any(|field|message.get(*field).is_some_and(has_tool_value))))
    }))
}
pub(super) fn refuse_upstream(request:tiny_http::Request,failure:UpstreamFailure){
    if failure.detail=="round_request_cancelled"{refuse(request,409,"round_request_cancelled","The round was released.");return;}
    if let Some(overflow)=read_context_window_exceeded(&failure){
        crate::respond_json_error(request,400,crate::CONTEXT_WINDOW_EXCEEDED_CODE,&json!({"error":{
            "type":"invalid_request_error","code":crate::CONTEXT_WINDOW_EXCEEDED_CODE,"message":overflow.message(),
            "effectiveContextTokens":overflow.effective_tokens,"requestedTokens":overflow.requested_tokens}}));return;
    }
    if let Some(busy)=read_retryable_refusal(&failure){
        crate::respond_json_error(request,busy.status,&busy.code,&json!({"error":{"type":"engine_error","code":busy.code,
            "message":busy.message(),"retryable":true,"retryAfterMs":busy.retry_after_ms}}));return;
    }
    refuse(request,502,"upstream_error",&failure.detail);
}

pub(crate) fn handle(mut request:tiny_http::Request,state:&Arc<crate::AppState>){
    let native=request.url().split('?').next()==Some("/api/chat");
    let headers=match crate::round_rpc::request_authority::read_headers(&request){
        Ok(Some(headers))=>headers,Ok(None)=>{refuse_for(request,native,400,"invalid_round_request","Round headers are required.");return;},
        Err(error)=>{refuse_for(request,native,error.http_status,error.code,&error.message);return;},
    };
    let (mut body,_)=match crate::read_json_body_checked(&mut request){
        Ok(body)=>body,Err(crate::BodyRefusal::TooLarge)=>{refuse_for(request,native,413,"request_too_large","Request exceeds 8 MiB.");return;},
        Err(crate::BodyRefusal::Malformed)=>{refuse_for(request,native,400,"invalid_json","Request body is not valid JSON.");return;},
    };
    let tag=body.get("model").and_then(Value::as_str).unwrap_or("");
    let Some(entry)=crate::resolve_startable_entry(state,tag)else{refuse_for(request,native,404,"model_not_found","Unknown local model.");return;};
    let flag=Arc::new(AtomicBool::new(false));
    let lease=match crate::round_rpc::request_authority::claim(state,&entry,&headers.binding,&headers.acquisition,&headers.token,Arc::clone(&flag)){
        Ok(lease)=>lease,Err(error)=>{refuse_for(request,native,error.http_status,error.code,&error.message);return;},
    };
    let Some((port,token,_))=state.runtime.chat_target().filter(|(_,_,tag)|tag==&entry.tag)else{
        refuse_for(request,native,409,"round_request_instance_unavailable","The acquired instance is no longer ready.");return;
    };
    if flag.load(Ordering::Acquire){refuse_for(request,native,409,"round_request_cancelled","The round was released.");return;}
    if native&&(["tools","tool_choice","parallel_tool_calls"].iter().any(|key|body.get(*key).is_some_and(has_tool_value))
        ||body.get("messages").and_then(Value::as_array).is_some_and(|messages|messages.iter().any(|message|
            matches!(message.get("role").and_then(Value::as_str),Some("tool"|"function"))||["tool_calls","function_call"].iter().any(|key|message.get(*key).is_some_and(has_tool_value))))){
        refuse_for(request,true,400,"round_native_tool_contract_unavailable","The native response schema has no tool-call contract; use an admitted OpenAI or Messages route.");return;
    }
    let stream=body.get("stream").and_then(Value::as_bool).unwrap_or(native);
    let id=crate::mint_id("req");body["requestId"]=json!(id);body["stream"]=json!(stream);
    let admitted=Admitted{port,token,body,id,lease,flag,native};
    if stream{super::raw_round_stream::stream(&state.runtime,request,admitted);return;}
    let buffered=if native{buffered_round_authority::request_native}else{buffered_round_authority::request};
    match buffered(port,&admitted.token,admitted.body,&admitted.id,admitted.lease,admitted.flag){
        Ok((mut document,mut lease))=>{
            if let Err(error)=lease.commit_round_authority(){refuse_for(request,native,error.http_status,error.code,&error.message);return;}
            state.runtime.record_engine_turn(document.get("usage"), document.get("timings"));
            if native{
                if unrepresentable_native_output(&document){refuse_for(request,true,502,"round_native_output_unrepresentable","The native schema cannot represent this tool or multi-choice response.");return;}
                crate::respond_json(request,200,&translate_openai_buffered_to_native(&entry.tag,&document));return;
            }
            let timings=document.get("timings").cloned();attach_usage_extension(&mut document,timings.as_ref());
            crate::respond_json(request,200,&document);
        },Err(failure)=>if native{refuse_native_upstream(request,failure)}else{refuse_upstream(request,failure)},
    }
}

#[cfg(test)]
#[path="raw_round_authority_tests.rs"]
mod tests;
