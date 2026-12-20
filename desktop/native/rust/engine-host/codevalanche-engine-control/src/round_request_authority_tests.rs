use super::*;
use std::sync::{Mutex,atomic::{AtomicBool,AtomicUsize,Ordering}};
use std::time::Duration;

fn entry()->CatalogEntry {CatalogEntry{id:"authority".into(),tag:"authority:1b".into(),model_id:"creator-local:authority".into(),
    label:"fixture".into(),repo:"synthetic".into(),file:"fixture.gguf".into(),quant:"fixture".into(),size_bytes:4,
    sha256:"a".repeat(64),download_url:String::new(),architecture_runnable:true,chat_template:None, extra_parts: Vec::new()}}
fn binding()->Value {json!({"engineGeneration":1,"modelGeneration":1,"planVersion":"b".repeat(64),"contextWindowTokens":32768})}
fn registry(guard:crate::runtime::RoundLease,entry:&CatalogEntry,binding:&Value)->Registry<crate::runtime::RoundLease>{
    let mut registry=Registry::default();let scope=json!({"modelId":entry.model_id,"artifactSha256":entry.sha256,"instanceBinding":binding}).to_string();
    registry.begin(&"a".repeat(32),&scope,None).unwrap();
    let reply=Reply{token:"fixture-lease-token".into(),binding:binding.clone(),model_id:entry.model_id.clone(),artifact_sha256:entry.sha256.clone(),loaded_generation:1};
    assert!(registry.publish(&"a".repeat(32),&scope,guard,reply).is_ok());registry
}

#[test]
fn http_authority_rejects_wrong_scope_token_and_terminal_round_before_backend_effect(){
    let root=std::env::temp_dir().join(crate::mint_id("l3-authority-http"));
    if std::env::var("L3_AUTHORITY_HTTP_CHILD").as_deref()!=Ok("1") {
        std::fs::create_dir_all(&root).unwrap();
        let output=std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact","round_rpc::request_authority::tests::http_authority_rejects_wrong_scope_token_and_terminal_round_before_backend_effect","--nocapture"])
            .env("L3_AUTHORITY_HTTP_CHILD","1").env("L3_AUTHORITY_ROOT",&root)
            .env("CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH",root.join("facade.jsonl"))
            .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR",&root).output().unwrap();
        std::fs::remove_dir_all(root).unwrap();
        let stdout=String::from_utf8_lossy(&output.stdout);assert!(stdout.contains("running 1 test"),"zero-test child: {stdout}");
        assert!(output.status.success(),"{stdout}\n{}",String::from_utf8_lossy(&output.stderr));return;
    }
    let root=std::path::PathBuf::from(std::env::var("L3_AUTHORITY_ROOT").unwrap());
    let backend=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());
    let backend_port=backend.server_addr().to_ip().unwrap().port();
    let calls=Arc::new(AtomicUsize::new(0));let done=Arc::new(AtomicBool::new(false));
    let (server_calls,server_done,server_backend)=(Arc::clone(&calls),Arc::clone(&done),Arc::clone(&backend));
    let backend_thread=std::thread::spawn(move||while !server_done.load(Ordering::Acquire){
        if let Some(request)=server_backend.recv_timeout(Duration::from_millis(50)).unwrap(){
            server_calls.fetch_add(1,Ordering::AcqRel);
            let body=json!({"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"ok"}}],
                "usage":{"prompt_tokens":1,"completion_tokens":1}}).to_string();
            request.respond(tiny_http::Response::from_string(body)).unwrap();
        }
    });
    let server=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());let port=server.server_addr().to_ip().unwrap().port();
    let entry=entry();let binding=binding();
    let (runtime,round)=crate::runtime::fixture_ready_round(&entry,backend_port,"fixture-backend-token",&binding);
    let state=Arc::new(crate::AppState{config:crate::Config{port,engine_root:root.join("engine"),model_store_root:root.join("models")},
        token:"fixture-control-token".into(),identity:crate::ProcessIdentity::capture(crate::now_ms().unwrap(),1).unwrap(),
        catalog:vec![entry.clone()],transfers:Mutex::new(Default::default()),runtime,round_claims:Mutex::new(registry(round,&entry,&binding)),
        shutdown:AtomicBool::new(false),server:Arc::clone(&server)});
    let handler_state=Arc::clone(&state);let handler=std::thread::spawn(move||for _ in 0..20{
        let request=handler_state.server.recv().unwrap();
        if matches!(request.url(),"/v1/chat/completions"|"/api/chat"){
            assert!(unsupported_inference_route(&request),"omitting the raw owner hook must retain the fail-closed guard");
        }
        crate::handle_request(request,&handler_state);
    });
    let mut statuses=Vec::new();let agent=ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build();
    for index in 0..20 {
        if index==3 {let guard=state.round_claims.lock().unwrap().release(&"a".repeat(32),None,None).unwrap();drop(guard);}
        if index==10 {
            let guard=state.runtime.round_lease_bound(&entry,&state.config.model_store_root,&state.config.engine_root,1,&binding.to_string()).unwrap();
            let scope=json!({"modelId":entry.model_id,"artifactSha256":entry.sha256,"instanceBinding":binding}).to_string();
            let mut registry=state.round_claims.lock().unwrap();registry.begin(&"b".repeat(32),&scope,None).unwrap();
            assert!(registry.publish(&"b".repeat(32),&scope,guard,Reply{token:"fixture-lease-b".into(),binding:binding.clone(),
                model_id:entry.model_id.clone(),artifact_sha256:entry.sha256.clone(),loaded_generation:1}).is_ok());
        }
        let mut observed=binding.clone();if [2,14,18].contains(&index){observed["contextWindowTokens"]=json!(16384);}
        let route=match index{4|10=>"/v1/messages",5|12..=15=>"/v1/chat/completions",6|16..=19=>"/api/chat",7=>"/api/generate",9|11=>"/v1/messages/count_tokens",_=>"/v1/responses"};
        let result=agent.post(&format!("http://127.0.0.1:{port}{route}"))
            .set("Authorization","Bearer fixture-control-token").set("Content-Type","application/json")
            .set("X-Codevalanche-Round-Contract",if index==8{"future"}else{"v1"}).set("X-Codevalanche-Round-Acquisition-Id",&if index==15||index==19{"c".repeat(32)}else if index>=10{"b".repeat(32)}else{"a".repeat(32)})
            .set("X-Codevalanche-Round-Lease-Token",if [1,13,17].contains(&index){"wrong-token"}else if index>=10{"fixture-lease-b"}else{"fixture-lease-token"})
            .set("X-Codevalanche-Instance-Binding",&observed.to_string())
            .send_string(&if index==4||index>=9 {json!({"model":entry.tag,"messages":[{"role":"user","content":"task"}],"max_tokens":16,"stream":false})}
                else{json!({"model":entry.tag,"input":"task","stream":false})}.to_string());
        statuses.push(match result {Ok(reply)=>reply.status(),Err(ureq::Error::Status(status,_))=>status,Err(error)=>panic!("{error}")});
    }
    handler.join().unwrap();done.store(true,Ordering::Release);backend_thread.join().unwrap();state.runtime.stop();
    assert_eq!(statuses,vec![200,403,409,409,409,409,409,501,400,409,200,200,200,403,409,409,200,403,409,409],"backend calls={}",calls.load(Ordering::Acquire));
    assert_eq!(calls.load(Ordering::Acquire),5,"only valid Responses, Messages, count_tokens (/tokenize), raw OpenAI and native calls reach the backend");
}

#[test]
fn http_round_release_cancels_admitted_output_before_any_tool_is_published(){
    let root=std::env::temp_dir().join(crate::mint_id("l3-round-cancel"));
    if std::env::var("L3_CANCEL_HTTP_CHILD").as_deref()!=Ok("1") {
        std::fs::create_dir_all(&root).unwrap();
        for protocol in ["responses","messages","openai","native"] {for phase in ["headers","body"] {
        let child_root=root.join(format!("{protocol}-{phase}"));std::fs::create_dir_all(&child_root).unwrap();
        let output=std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact","round_rpc::request_authority::tests::http_round_release_cancels_admitted_output_before_any_tool_is_published","--nocapture"])
            .env("L3_CANCEL_HTTP_CHILD","1").env("L3_GATE_PROTOCOL",protocol).env("L3_BUFFERED_PHASE",phase).env("L3_AUTHORITY_ROOT",&child_root)
            .env("CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH",child_root.join("facade.jsonl"))
            .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR",&child_root).output().unwrap();
        let stdout=String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("running 1 test"),"zero-test child is not evidence: {stdout}");
        assert!(output.status.success(),"{protocol}/{phase}: {stdout}\n{}",String::from_utf8_lossy(&output.stderr));
        }}std::fs::remove_dir_all(root).unwrap();return;
    }
    let root=std::path::PathBuf::from(std::env::var("L3_AUTHORITY_ROOT").unwrap());
    let messages=std::env::var("L3_GATE_PROTOCOL").as_deref()==Ok("messages");
    let openai=std::env::var("L3_GATE_PROTOCOL").as_deref()==Ok("openai");
    let native=std::env::var("L3_GATE_PROTOCOL").as_deref()==Ok("native");
    let held_body=std::env::var("L3_BUFFERED_PHASE").as_deref()==Ok("body");
    struct HeldBody{prefix:std::io::Cursor<Vec<u8>>,reply:std::io::Cursor<Vec<u8>>,entered:Option<std::sync::mpsc::Sender<()>>,resume:std::sync::mpsc::Receiver<()>}
    impl std::io::Read for HeldBody{fn read(&mut self,buf:&mut[u8])->std::io::Result<usize>{
        let n=self.prefix.read(buf)?;if n>0{return Ok(n)}
        if let Some(entered)=self.entered.take(){entered.send(()).unwrap();self.resume.recv_timeout(Duration::from_secs(3)).unwrap();}
        self.reply.read(buf)
    }}
    let backend=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());let backend_port=backend.server_addr().to_ip().unwrap().port();
    let (entered_tx,entered_rx)=std::sync::mpsc::channel();let(resume_tx,resume_rx)=std::sync::mpsc::channel();
    let backend_thread=std::thread::spawn(move||{
        let mut request=backend.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
        let mut raw=String::new();request.as_reader().read_to_string(&mut raw).unwrap();let original:Value=serde_json::from_str(&raw).unwrap();
        let generation=std::thread::spawn(move||{
        let reply=json!({"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant",
            "tool_calls":[{"id":"call","type":"function","function":{"name":"fixture_tool","arguments":"{}"}}]}}]}).to_string();
        if held_body{
            request.respond(tiny_http::Response::new(tiny_http::StatusCode(200),vec![],HeldBody{
                prefix:std::io::Cursor::new(vec![b' ';16384]),reply:std::io::Cursor::new(reply.into_bytes()),entered:Some(entered_tx),resume:resume_rx},None,None)).unwrap();
        }else{
            entered_tx.send(()).unwrap();resume_rx.recv_timeout(Duration::from_secs(3)).unwrap();
            request.respond(tiny_http::Response::from_string(reply)).unwrap();
        }
        });
        let mut cancel=backend.recv_timeout(Duration::from_secs(3)).unwrap().expect("buffered release must reach host /cancel before model reply");
        assert_eq!(cancel.url(),"/cancel");let mut raw=String::new();cancel.as_reader().read_to_string(&mut raw).unwrap();
        let payload:Value=serde_json::from_str(&raw).unwrap();assert_eq!(payload["requestId"],original["requestId"]);
        assert!(payload["requestId"].as_str().is_some_and(|id|!id.is_empty()));
        cancel.respond(tiny_http::Response::from_string(json!({"ok":true,"requestId":payload["requestId"],"state":"cancelling"}).to_string())).unwrap();
        generation.join().unwrap();
    });
    let server=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());let port=server.server_addr().to_ip().unwrap().port();
    let entry=entry();let binding=binding();let(runtime,round)=crate::runtime::fixture_ready_round(&entry,backend_port,"fixture-backend-token",&binding);
    let state=Arc::new(crate::AppState{config:crate::Config{port,engine_root:root.join("engine"),model_store_root:root.join("models")},
        token:"fixture-control-token".into(),identity:crate::ProcessIdentity::capture(crate::now_ms().unwrap(),1).unwrap(),catalog:vec![entry.clone()],
        transfers:Mutex::new(Default::default()),runtime,round_claims:Mutex::new(registry(round,&entry,&binding)),shutdown:AtomicBool::new(false),server:Arc::clone(&server)});
    let handler_state=Arc::clone(&state);let handler=std::thread::spawn(move||{let mut jobs=Vec::new();for _ in 0..2{
        let request=handler_state.server.recv().unwrap();let state=Arc::clone(&handler_state);jobs.push(std::thread::spawn(move||crate::handle_request(request,&state)));
    }for job in jobs{job.join().unwrap();}});
    let client=std::thread::spawn(move||{
        let route=if messages{"/v1/messages"}else if openai{"/v1/chat/completions"}else if native{"/api/chat"}else{"/v1/responses"};
        let response=ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build().post(&format!("http://127.0.0.1:{port}{route}"))
            .set("Authorization","Bearer fixture-control-token").set("Content-Type","application/json")
            .set("X-Codevalanche-Round-Contract","v1").set("X-Codevalanche-Round-Acquisition-Id",&"a".repeat(32))
            .set("X-Codevalanche-Round-Lease-Token","fixture-lease-token").set("X-Codevalanche-Instance-Binding",&binding.to_string())
            .send_string(&if messages||openai||native{json!({"model":entry.tag,"messages":[{"role":"user","content":"task"}],"max_tokens":16,"stream":false})}
                else{json!({"model":entry.tag,"input":"task","stream":false})}.to_string());
        let response=match response{Ok(response)=>response,Err(ureq::Error::Status(_,response))=>response,Err(error)=>panic!("{error}")};
        (response.status(),response.into_string().unwrap())
    });
    entered_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    let release=ureq::post(&format!("http://127.0.0.1:{port}/api/runtime/round/release")).set(crate::TOKEN_HEADER,&state.token)
        .set("Content-Type","application/json").send_string(&json!({"acquisitionId":"a".repeat(32),"leaseToken":"fixture-lease-token"}).to_string()).unwrap();
    assert_eq!(release.status(),200);
    let(status,body)=client.join().unwrap();handler.join().unwrap();
    assert_eq!(state.runtime.snapshot(1)["activeRequests"],1,"blocking upstream worker must retain its lease after client cancellation");
    resume_tx.send(()).unwrap();backend_thread.join().unwrap();
    let deadline=std::time::Instant::now()+Duration::from_secs(3);
    while state.runtime.snapshot(1)["activeRequests"]!=0&&std::time::Instant::now()<deadline{std::thread::sleep(Duration::from_millis(5));}
    assert_eq!(state.runtime.snapshot(1)["activeRequests"],0,"retired upstream worker must release its lease");state.runtime.stop();
    assert_eq!(status,409,"{body}");assert!(body.contains("round_request_cancelled"),"{body}");
    assert!(!body.contains("function_call")&&!body.contains("tool_use"),"cancelled authority must not publish a tool call: {body}");
}

#[test]
fn streaming_round_release_cancels_upstream_without_publishing_tool_done(){
    use std::io::Read;
    let root=std::env::temp_dir().join(crate::mint_id("l3-round-stream"));
    if std::env::var("L3_STREAM_HTTP_CHILD").as_deref()!=Ok("1") {
        std::fs::create_dir_all(&root).unwrap();
        for protocol in ["responses","messages","openai","native"] {for phase in ["headers","body"] {
        let child_root=root.join(format!("{protocol}-{phase}"));std::fs::create_dir_all(&child_root).unwrap();
        let output=std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact","round_rpc::request_authority::tests::streaming_round_release_cancels_upstream_without_publishing_tool_done","--nocapture"])
            .env("L3_STREAM_HTTP_CHILD","1").env("L3_GATE_PROTOCOL",protocol).env("L3_STREAM_PHASE",phase).env("L3_AUTHORITY_ROOT",&child_root)
            .env("CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH",child_root.join("facade.jsonl"))
            .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR",&child_root).output().unwrap();
        let stdout=String::from_utf8_lossy(&output.stdout);assert!(stdout.contains("running 1 test"),"zero-test child: {stdout}");
        assert!(output.status.success(),"{protocol}/{phase}: {stdout}\n{}",String::from_utf8_lossy(&output.stderr));
        }}std::fs::remove_dir_all(root).unwrap();return;
    }
    struct Paused {data:std::io::Cursor<Vec<u8>>,entered:Option<std::sync::mpsc::Sender<()>>,resume:std::sync::mpsc::Receiver<()>}
    impl Read for Paused {fn read(&mut self,buf:&mut[u8])->std::io::Result<usize>{
        let n=self.data.read(buf)?;if n>0{return Ok(n)}
        if let Some(entered)=self.entered.take(){let _=entered.send(());let _=self.resume.recv_timeout(Duration::from_secs(3));}
        Ok(0)
    }}
    let root=std::path::PathBuf::from(std::env::var("L3_AUTHORITY_ROOT").unwrap());
    let messages=std::env::var("L3_GATE_PROTOCOL").as_deref()==Ok("messages");
    let openai=std::env::var("L3_GATE_PROTOCOL").as_deref()==Ok("openai");
    let native=std::env::var("L3_GATE_PROTOCOL").as_deref()==Ok("native");
    let held_headers=std::env::var("L3_STREAM_PHASE").as_deref()==Ok("headers");
    let backend=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());let backend_port=backend.server_addr().to_ip().unwrap().port();
    let(entered_tx,entered_rx)=std::sync::mpsc::channel();let(resume_tx,resume_rx)=std::sync::mpsc::channel();
    let cancelled=Arc::new(AtomicBool::new(false));let observed_cancel=Arc::clone(&cancelled);
    let backend_thread=std::thread::spawn(move||{
        let mut request=backend.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
        let mut upstream_body=String::new();request.as_reader().read_to_string(&mut upstream_body).unwrap();
        let upstream:Value=serde_json::from_str(&upstream_body).unwrap();
        let first=format!("data: {}\n\n: {}\n\n",if native{json!({"choices":[{"delta":{"content":"native-prefix"}}]})}else{json!({"choices":[{"delta":{"tool_calls":[
            {"index":0,"id":"call","type":"function","function":{"name":"fixture_tool","arguments":"{}"}},
            {"index":1,"id":"call2","type":"function","function":{"name":"second_tool","arguments":"{}"}}]}}]})}," ".repeat(16384));
        let model_thread=std::thread::spawn(move||{
            if held_headers{
                entered_tx.send(()).unwrap();resume_rx.recv_timeout(Duration::from_secs(3)).unwrap();
                let _=request.respond(tiny_http::Response::from_string(first));
            }else{
                let data=Paused{data:std::io::Cursor::new(first.into_bytes()),entered:Some(entered_tx),resume:resume_rx};
                let _=request.respond(tiny_http::Response::new(tiny_http::StatusCode(200),
                    vec![tiny_http::Header::from_bytes("Content-Type","text/event-stream").unwrap()],data,None,None));
            }
        });
        let mut cancel=backend.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();assert_eq!(cancel.url(),"/cancel");
        let mut raw=String::new();cancel.as_reader().read_to_string(&mut raw).unwrap();let id:Value=serde_json::from_str(&raw).unwrap();
        assert!(upstream["requestId"].as_str().is_some_and(|id|!id.is_empty()));assert_eq!(id["requestId"],upstream["requestId"]);
        observed_cancel.store(true,Ordering::Release);
        cancel.respond(tiny_http::Response::from_string(json!({"ok":true,"requestId":id["requestId"],"state":"cancelling"}).to_string())).unwrap();
        while !model_thread.is_finished(){
            if let Some(mut repeated)=backend.recv_timeout(Duration::from_millis(50)).unwrap(){
                assert_eq!(repeated.url(),"/cancel");let mut raw=String::new();repeated.as_reader().read_to_string(&mut raw).unwrap();
                let repeated_id:Value=serde_json::from_str(&raw).unwrap();assert_eq!(repeated_id["requestId"],upstream["requestId"]);
                repeated.respond(tiny_http::Response::from_string(json!({"ok":true,"requestId":repeated_id["requestId"],"state":"already_cancelling"}).to_string())).unwrap();
            }
        }
        model_thread.join().unwrap();
    });
    let server=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());let port=server.server_addr().to_ip().unwrap().port();let entry=entry();let binding=binding();
    let(runtime,round)=crate::runtime::fixture_ready_round(&entry,backend_port,"fixture-backend-token",&binding);
    let state=Arc::new(crate::AppState{config:crate::Config{port,engine_root:root.join("engine"),model_store_root:root.join("models")},token:"fixture-control-token".into(),
        identity:crate::ProcessIdentity::capture(crate::now_ms().unwrap(),1).unwrap(),catalog:vec![entry.clone()],transfers:Mutex::new(Default::default()),runtime,
        round_claims:Mutex::new(registry(round,&entry,&binding)),shutdown:AtomicBool::new(false),server:Arc::clone(&server)});
    let handler_state=Arc::clone(&state);let handler=std::thread::spawn(move||{let mut jobs=Vec::new();for _ in 0..2{
        let request=handler_state.server.recv().unwrap();let state=Arc::clone(&handler_state);jobs.push(std::thread::spawn(move||crate::handle_request(request,&state)));
    }for job in jobs{job.join().unwrap();}});
    let client=std::thread::spawn(move||{let result=ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build().post(&format!("http://127.0.0.1:{port}{}",if messages{"/v1/messages"}else if openai{"/v1/chat/completions"}else if native{"/api/chat"}else{"/v1/responses"}))
        .set("Authorization","Bearer fixture-control-token").set("Content-Type","application/json").set("X-Codevalanche-Round-Contract","v1")
        .set("X-Codevalanche-Round-Acquisition-Id",&"a".repeat(32)).set("X-Codevalanche-Round-Lease-Token","fixture-lease-token")
        .set("X-Codevalanche-Instance-Binding",&binding.to_string()).send_string(&if messages||openai||native{json!({"model":entry.tag,"messages":[{"role":"user","content":"task"}],"max_tokens":16,"stream":true})}
            else{json!({"model":entry.tag,"input":"task","stream":true})}.to_string())
        ;let response=match result{Ok(response)=>response,Err(ureq::Error::Status(_,response))=>response,Err(error)=>panic!("{error}")};
        (response.status(),response.into_string().unwrap())});
    entered_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    let release=ureq::post(&format!("http://127.0.0.1:{port}/api/runtime/round/release")).set(crate::TOKEN_HEADER,&state.token).set("Content-Type","application/json")
        .send_string(&json!({"acquisitionId":"a".repeat(32),"leaseToken":"fixture-lease-token"}).to_string()).unwrap();assert_eq!(release.status(),200);
    let(status,wire)=client.join().unwrap();handler.join().unwrap();
    assert_eq!(state.runtime.snapshot(1)["activeRequests"],1,"stream reader must retain custody after facade cancellation");
    resume_tx.send(()).unwrap();backend_thread.join().unwrap();
    let deadline=std::time::Instant::now()+Duration::from_secs(3);
    while state.runtime.snapshot(1)["activeRequests"]!=0&&std::time::Instant::now()<deadline{std::thread::sleep(Duration::from_millis(5));}
    assert_eq!(state.runtime.snapshot(1)["activeRequests"],0,"retired stream reader must release custody");state.runtime.stop();
    assert!(cancelled.load(Ordering::Acquire));assert!(wire.contains("round_request_cancelled"),"{wire}");
    if held_headers{assert_eq!(status,409,"cancellation before stream headers retains HTTP refusal: {wire}");}
    else{assert_eq!(status,200);assert!(wire.contains(if messages{"event: error"}else if openai||native{"\"error\""}else{"response.failed"}),"{wire}");}
    if openai{assert!(!wire.contains("tool_calls")&&!wire.contains("[DONE]")&&!wire.contains("finish_reason"),"cancelled raw stream cannot publish tool or success: {wire}");}
    if native{assert!(!wire.contains("done_reason")&&!wire.contains("tool_calls"),"cancelled native stream cannot publish success: {wire}");}
    if messages{assert!(!wire.contains("message_stop")&&!wire.contains("content_block_stop")&&!wire.contains("tool_use"),"cancelled Messages cannot publish tool completion or terminal success: {wire}");}
    assert!(!wire.contains("response.function_call_arguments.done")&&!wire.contains("response.custom_tool_call_input.done"),"{wire}");
}
