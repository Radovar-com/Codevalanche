use super::*;
use std::sync::Mutex;

#[test]
fn normal_raw_openai_caller_preserves_buffered_default_stream_tools_and_measurements(){
    let root=std::env::temp_dir().join(crate::mint_id("l3-raw-success"));
    if std::env::var("L3_RAW_SUCCESS_CHILD").as_deref()!=Ok("1"){
        std::fs::create_dir_all(&root).unwrap();
        let output=std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact","runtime::raw_round_authority::tests::normal_raw_openai_caller_preserves_buffered_default_stream_tools_and_measurements","--nocapture"])
            .env("L3_RAW_SUCCESS_CHILD","1").env("L3_RAW_ROOT",&root)
            .env_remove("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE")
            .env("CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH",root.join("facade.jsonl"))
            .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR",&root).output().unwrap();
        std::fs::remove_dir_all(root).unwrap();let stdout=String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("running 1 test"),"zero-test child: {stdout}");
        assert!(output.status.success(),"{stdout}\n{}",String::from_utf8_lossy(&output.stderr));return;
    }
    let root=PathBuf::from(std::env::var("L3_RAW_ROOT").unwrap());
    let entry=CatalogEntry{id:"raw".into(),tag:"raw:1b".into(),model_id:"creator-local:raw".into(),label:"fixture".into(),
        repo:"synthetic".into(),file:"fixture.gguf".into(),quant:"fixture".into(),size_bytes:4,sha256:"a".repeat(64),
        download_url:String::new(),architecture_runnable:true,chat_template:None, extra_parts: Vec::new()};
    let binding=json!({"engineGeneration":1,"modelGeneration":1,"planVersion":"b".repeat(64),"contextWindowTokens":32768});
    let backend=tiny_http::Server::http(("127.0.0.1",0)).unwrap();let backend_port=backend.server_addr().to_ip().unwrap().port();
    let backend_thread=std::thread::spawn(move||for case in 0..3{
        let streaming=case!=0;
        let mut request=backend.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();assert_eq!(request.url(),"/v1/chat/completions");
        assert!(!request.headers().iter().any(|header|header.field.equiv("X-Codevalanche-Round-Lease-Token")));
        let mut raw=String::new();request.as_reader().read_to_string(&mut raw).unwrap();let body:Value=serde_json::from_str(&raw).unwrap();
        assert_eq!(body["stream"],streaming);assert_eq!(body["messages"][0]["content"],"task");
        assert!(body["requestId"].as_str().is_some_and(|id|id.starts_with("req_")&&id!="caller-spoofed"));
        let tool=json!({"index":0,"id":"call","type":"function","function":{"name":"fixture_tool","arguments":"{}"}});
        let document=if streaming{
            format!("data: {}\r\n\r\ndata: {}\n\ndata: {}\n\n{}",
                json!({"choices":[{"index":0,"delta":{"content":"prefix","reasoning_content":"think"},"finish_reason":null}]}),
                json!({"choices":[{"index":0,"delta":{"tool_calls":[tool]},"finish_reason":null}]}),
                json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":2,"completion_tokens":3},
                    "timings":{"prompt_n":2,"prompt_ms":10,"predicted_n":3,"predicted_ms":20}}),if case!=2{"data: [DONE]\n\n"}else{""})
        }else{json!({"choices":[{"message":{"role":"assistant","content":"buffered","reasoning_content":"think"},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":2,"completion_tokens":3},"timings":{"predicted_n":3,"predicted_ms":20}}).to_string()};
        request.respond(tiny_http::Response::from_string(document)).unwrap();
        if case==2{
            let cancel=backend.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();assert_eq!(cancel.url(),"/cancel");
            cancel.respond(tiny_http::Response::from_string(json!({"error":"cancel_request_already_finished"}).to_string()).with_status_code(409)).unwrap();
        }
    });
    let server=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());let port=server.server_addr().to_ip().unwrap().port();
    let(runtime,guard)=fixture_ready_round(&entry,backend_port,"fixture-host-token",&binding);
    // Registry representation is owned by L1; acquire through its normal RPC instead of constructing private Reply.
    drop(guard);
    let state=Arc::new(crate::AppState{config:crate::Config{port,engine_root:root.join("engine"),model_store_root:root.join("models")},
        token:"fixture-control-token".into(),identity:crate::ProcessIdentity::capture(crate::now_ms().unwrap(),1).unwrap(),catalog:vec![entry.clone()],
        runtime,round_claims:Mutex::new(Default::default()),shutdown:AtomicBool::new(false),server:Arc::clone(&server)});
    let handler_state=Arc::clone(&state);let handler=std::thread::spawn(move||for _ in 0..5{crate::handle_request(handler_state.server.recv().unwrap(),&handler_state);});
    let agent=ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build();
    let acquired=agent.post(&format!("http://127.0.0.1:{port}/api/runtime/round/acquire")).set(crate::TOKEN_HEADER,&state.token)
        .set("Content-Type","application/json").send_string(&json!({"acquisitionId":"a".repeat(32),"model":entry.tag,"modelId":entry.model_id,
            "artifactSha256":entry.sha256,"instanceBinding":binding}).to_string()).unwrap().into_string().unwrap();
    let acquired:Value=serde_json::from_str(&acquired).unwrap();
    let token=acquired["leaseToken"].as_str().expect("normal acquire must return token");
    for case in 0..3{
        let streaming=case!=0;
        let mut body=json!({"model":entry.tag,"messages":[{"role":"user","content":"task"}],"requestId":"caller-spoofed"});
        if streaming{body["stream"]=json!(true);}
        let result=agent.post(&format!("http://127.0.0.1:{port}/v1/chat/completions")).set("Authorization","Bearer fixture-control-token")
            .set("Content-Type","application/json").set("X-Codevalanche-Round-Contract","v1").set("X-Codevalanche-Round-Acquisition-Id",&"a".repeat(32))
            .set("X-Codevalanche-Round-Lease-Token",token).set("X-Codevalanche-Instance-Binding",&binding.to_string()).send_string(&body.to_string());
        let response=match result{Ok(response)=>response,Err(ureq::Error::Status(_,response))=>response,Err(error)=>panic!("{error}")};
        assert_eq!(response.status(),200);
        let wire=response.into_string().unwrap();
        if case==2{assert!(wire.contains("upstream_incomplete")&&!wire.contains("tool_calls")&&!wire.contains("data: [DONE]")&&!wire.contains("done_reason"),"uncommitted terminal output: {wire}");}
        else if streaming{assert!(wire.contains("tool_calls")&&wire.contains("data: [DONE]"),"{wire}");
            assert!(wire.contains("\"predictedTokens\":3"),"{wire}");assert!(wire.find("fixture_tool").unwrap()<wire.find("data: [DONE]").unwrap());}
        else{let parsed:Value=serde_json::from_str(&wire).unwrap();assert_eq!(parsed["choices"][0]["message"]["content"],"buffered");assert_eq!(parsed["usage"]["codevalanche"]["predictedTokens"].as_f64(),Some(3.0));}
    }
    agent.post(&format!("http://127.0.0.1:{port}/api/runtime/round/release")).set(crate::TOKEN_HEADER,&state.token).set("Content-Type","application/json")
        .send_string(&json!({"acquisitionId":"a".repeat(32),"leaseToken":token}).to_string()).unwrap();
    handler.join().unwrap();backend_thread.join().unwrap();state.runtime.stop();
}
