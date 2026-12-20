//! OpenAI SSE adapter over the existing upstream waiter, pump and parser.
use super::*;
use super::raw_round_authority::{Admitted,error_for,refuse_upstream,refuse_native_upstream,unrepresentable_native_output};
use std::sync::atomic::Ordering;

fn failure(code:&str,message:&str)->StreamFailure{StreamFailure{code:code.into(),message:message.into(),retryable:false,retry_after_ms:None}}
fn relay(client:&mut dyn Write,bytes:&[u8])->std::io::Result<()>{
    crate::write_flushed(client,format!("{:x}\r\n",bytes.len()).as_bytes())?;
    crate::write_flushed(client,bytes)?;crate::write_flushed(client,b"\r\n")
}
pub(super) fn stream(runtime:&RuntimeSupervisor,request:tiny_http::Request,mut admitted:Admitted){
    if admitted.native{admitted.body=translate_codevalanche_native_chat_body(admitted.body);}
    let mut request=Some(request);let mut client:Option<Box<dyn Write+Send>>=None;
    let mut beat=||{
        if admitted.flag.load(Ordering::Acquire){return Err(std::io::Error::new(std::io::ErrorKind::Interrupted,"round cancelled"));}
        if let Some(request)=request.take(){
            client=Some(request.into_writer());
            let headers:&[u8]=if admitted.native{b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n"}
                else{b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n"};
            crate::write_flushed(client.as_mut().unwrap().as_mut(),headers)?;
        }
        heartbeat(client.as_mut().unwrap().as_mut(),admitted.native)
    };
    // Only the model label is needed after dispatching the history.
    let tag = admitted.body["model"].as_str().unwrap_or("").to_owned();
    let mut upstream=wait_for_openai_stream_with_custody(admitted.port,&admitted.token,admitted.body.take(),&admitted.id,&mut beat,admitted.lease.retain_upstream());
    if admitted.flag.load(Ordering::Acquire){
        if upstream.is_ok(){cancel_upstream_request(admitted.port,&admitted.token,&admitted.id);}
        upstream=Err(UpstreamFailure{status:Some(409),body:String::new(),detail:"round_request_cancelled".into()});
    }else if upstream.is_ok()&&beat().is_err(){
        cancel_upstream_request(admitted.port,&admitted.token,&admitted.id);return;
    }
    drop(beat);
    let upstream=match upstream{
        Ok(upstream)=>upstream,Err(failure)=>{
            if let Some(request)=request.take(){if admitted.native{refuse_native_upstream(request,failure)}else{refuse_upstream(request,failure)}}
            else if let Some(client)=client.as_mut(){let code=if failure.detail=="round_request_cancelled"{"round_request_cancelled"}else{"upstream_error"};
                let _=write_error(client.as_mut(),admitted.native,code,&failure.detail);let _=crate::write_flushed(client.as_mut(),b"0\r\n\r\n");}
            return;
        }
    };
    let mut client=client.expect("successful waiter writes headers");
    let mut pump=UpstreamPump::start_with_custody(upstream.into_reader(),admitted.lease.retain_upstream());
    if let Err(failure)=copy(runtime,client.as_mut(),&mut pump,&mut admitted,&tag){
        cancel_upstream_request(admitted.port,&admitted.token,&admitted.id);
        let _=write_error(client.as_mut(),admitted.native,&failure.code,&failure.message);
        let _=crate::write_flushed(client.as_mut(),b"0\r\n\r\n");
    }
}
fn heartbeat(client:&mut dyn Write,native:bool)->std::io::Result<()>{
    crate::write_flushed(client,if native{b"1\r\n\n\r\n"}else{b"e\r\n: keep-alive\n\n\r\n"})
}
fn write_error(client:&mut dyn Write,native:bool,code:&str,message:&str)->std::io::Result<()>{
    let document=error_for(native,code,message);
    if native{crate::write_ndjson_chunk(client,&document)}else{crate::write_sse_data_chunk(client,&document.to_string())}
}

fn copy(runtime:&RuntimeSupervisor,client:&mut dyn Write,pump:&mut UpstreamPump,admitted:&mut Admitted,tag:&str)->Result<(),StreamFailure>{
    let mut events=crate::stream_sse::SseFrameReader::new();let mut held=false;let mut pending=Vec::new();
    let mut stream_state=ChatStreamState::default();
    loop{
        if admitted.flag.load(Ordering::Acquire){return Err(failure("round_request_cancelled","The round was released."));}
        let bytes=match pump.next(Duration::from_millis(250)){
            UpstreamChunk::Idle=>{heartbeat(client,admitted.native).map_err(|_|failure("client_disconnected","Client disconnected."))?;continue;},
            UpstreamChunk::Data(bytes)=>bytes,UpstreamChunk::Eof=>Vec::new(),
            UpstreamChunk::Failed(message)=>return Err(failure("upstream_error",&message)),
        };
        let eof=bytes.is_empty();let frames=if eof{events.finish().map(|end|end.frames)}else{events.push(&bytes)}
            .map_err(|error|failure(error.code(),&error.to_string()))?;
        for frame in frames{
            if admitted.flag.load(Ordering::Acquire){return Err(failure("round_request_cancelled","The round was released."));}
            if frame.data=="[DONE]"{
                admitted.lease.commit_round_authority().map_err(|error|failure(error.code,&error.message))?;
                stream_state.publish(runtime);
                if admitted.native{
                    crate::write_ndjson_chunk(client,&done_frame(tag,&stream_state)).map_err(|_|failure("client_disconnected","Client disconnected."))?;
                }else{
                    if !pending.is_empty(){relay(client,&pending).map_err(|_|failure("client_disconnected","Client disconnected."))?;}
                    relay(client,format!("{}{}",frame.text,frame.separator).as_bytes()).map_err(|_|failure("client_disconnected","Client disconnected."))?;
                }
                crate::write_flushed(client,b"0\r\n\r\n").map_err(|_|failure("client_disconnected","Client disconnected."))?;return Ok(());
            }
            let parsed = if frame.data.is_empty() {
                None
            } else {
                Some(serde_json::from_str::<Value>(&frame.data)
                    .map_err(|_| failure("invalid_upstream_event", "Invalid upstream JSON event."))?)
            };
            if let Some(parsed) = parsed.as_ref() {
                if let Some(error) = stream_failure(parsed) { return Err(error); }
                if admitted.native{
                    if unrepresentable_native_output(parsed){return Err(failure("round_native_output_unrepresentable","The native schema cannot represent this tool or multi-choice response."));}
                    if let Some(translated)=translate_native_chunk(parsed,tag,&mut stream_state){
                        crate::write_ndjson_chunk(client,&translated).map_err(|_|failure("client_disconnected","Client disconnected."))?;
                    }
                    continue;
                }
                stream_state.observe(parsed);
                held|=parsed.get("choices").and_then(Value::as_array).is_some_and(|choices|choices.iter().any(|choice|{
                    choice.get("finish_reason").is_some_and(|value|!value.is_null())||choice.get("delta").is_some_and(|delta|
                        ["tool_calls","function_call"].iter().any(|key|delta.get(*key).is_some_and(|value|!value.is_null())))
                }));
            }
            if admitted.native{continue;}
            let wire=decorate_parsed_event(&frame.text,&frame.separator,parsed);
            if held{
                if pending.len().saturating_add(wire.len())>8*1024*1024{return Err(failure("round_tool_output_too_large","Round pending output exceeds 8 MiB."));}
                pending.extend_from_slice(wire.as_bytes());
            }else{relay(client,wire.as_bytes()).map_err(|_|failure("client_disconnected","Client disconnected."))?;}
        }
        if eof{return Err(failure("upstream_incomplete","Upstream ended without [DONE]."));}
    }
}
