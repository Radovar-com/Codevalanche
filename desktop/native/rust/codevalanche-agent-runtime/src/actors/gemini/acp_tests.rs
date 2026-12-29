use super::*;

fn dialogue(resume: Option<&str>) -> Dialogue {
    let config = super::super::GeminiRun {
        helper: Default::default(), args: vec![], prompt: "Read it".into(), run_id: "run".into(),
        selected_model: "gemini-x".into(), resume_session_id: resume.map(str::to_owned), known_secrets: vec![],
        environment_overlay: Default::default(), mcp: None,
        acp: Some(AcpTurn { cwd: "/project".into(), files: vec!["/copies/my notes.txt".into()], server_name: "server".into() }),
        attachments: None,
    };
    let mut dialogue = Dialogue::new(&config).unwrap();
    assert_eq!(dialogue.begin().unwrap()["method"], "initialize");
    dialogue
}
fn feed(dialogue: &mut Dialogue, frame: Value) -> (Step, Vec<Value>) {
    let step = dialogue.feed(format!("{frame}\n").as_bytes()).unwrap();
    let lines = step.lines.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    (step, lines)
}
fn update(update: Value) -> Value {
    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":update}})
}

#[test]
fn a_new_session_gets_the_prompt_and_its_files() {
    let mut d = dialogue(None);
    let (step, _) = feed(&mut d, json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}));
    assert_eq!(step.frames[0]["method"], "session/new");
    assert_eq!(step.frames[0]["params"], json!({"cwd":"/project","mcpServers":[]}));
    let (step, lines) = feed(&mut d, json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"s","models":{"currentModelId":"gemini-y"}}}));
    assert_eq!(lines, [json!({"type":"init","session_id":"s","model":"gemini-y"})]);
    assert_eq!(step.prompt.unwrap()["params"], json!({"sessionId":"s","prompt":[
        {"type":"text","text":"Read it"},
        {"type":"resource_link","name":"my notes.txt","uri":"file:///copies/my notes.txt"}]}));
}

#[test]
fn a_continued_session_does_not_say_its_past_again() {
    let mut d = dialogue(Some("past"));
    let (step, _) = feed(&mut d, json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}));
    assert_eq!(step.frames[0]["method"], "session/load");
    assert_eq!(step.frames[0]["params"]["sessionId"], "past");
    let (_, lines) = feed(&mut d, update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"old"}})));
    assert!(lines.is_empty(), "{lines:?}");
    let (step, lines) = feed(&mut d, json!({"jsonrpc":"2.0","id":2,"result":{}}));
    assert_eq!(lines, [json!({"type":"init","session_id":"past","model":"gemini-x"})]);
    assert!(step.prompt.is_some());
    let (_, lines) = feed(&mut d, update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"new"}})));
    assert_eq!(lines[0]["content"], "new");
}

#[test]
fn tools_and_the_answer_are_told_as_headless_lines() {
    let mut d = dialogue(None);
    d.open = true;
    let (_, lines) = feed(&mut d, update(json!({"sessionUpdate":"tool_call","toolCallId":"run_shell_command__7","title":"git status","kind":"execute","status":"in_progress"})));
    assert_eq!(lines, [json!({"type":"tool_use","tool_id":"run_shell_command__7","tool_name":"run_shell_command","parameters":{"command":"git status"}})]);
    let (_, lines) = feed(&mut d, update(json!({"sessionUpdate":"tool_call_update","toolCallId":"run_shell_command__7","status":"completed","content":[{"type":"content","content":{"type":"text","text":"clean"}}]})));
    assert_eq!(lines, [json!({"type":"tool_result","tool_id":"run_shell_command__7","status":"success","output":"clean"})]);
    let (step, _) = feed(&mut d, json!({"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"s","options":[{"optionId":"yes","kind":"allow_once"},{"optionId":"no","kind":"reject_once"}]}}));
    assert_eq!(step.frames, [json!({"jsonrpc":"2.0","id":0,"result":{"outcome":{"outcome":"selected","optionId":"no"}}})]);
    // The app's own reaction is the one tool that is not refused; another server's is.
    for (server, option) in [("server", "yes"), ("other", "no")] {
        let (step, _) = feed(&mut d, json!({"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"s","options":[{"optionId":"yes","kind":"allow_once"},{"optionId":"no","kind":"reject_once"}],
            "toolCall":{"toolCallId":"1","title":"codevalanche_react(emoji: like)","_meta":{"gemini-cli":{"mcp":{"server_name":server,"tool_name":"codevalanche_react"}}}}}}));
        assert_eq!(step.frames[0]["result"]["outcome"]["optionId"], option);
    }
    let done = answered(&json!({"stopReason":"end_turn","usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5},"_meta":{"quota":{"model_usage":[{"model":"gemini-y","token_count":{"input_tokens":3,"output_tokens":2}}]}}}));
    assert_eq!(done["status"], "success");
    let usage = super::super::read_usage(&done["stats"]);
    assert_eq!((&usage["totalTokens"], &usage["perModel"][0]["modelId"]), (&json!(5), &json!("gemini-y")));
}

#[test]
fn an_error_ends_the_turn_and_keeps_its_code() {
    let mut d = dialogue(Some("past"));
    feed(&mut d, json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}));
    let (_, lines) = feed(&mut d, json!({"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Internal error","data":{"details":"Invalid session identifier \"past\"."}}}));
    assert!(d.ended && d.session_missing);
    assert_eq!(lines[0]["status"], "error");
    let mut d = dialogue(None);
    d.open = true;
    d.client.request("session/prompt", json!({})).unwrap();
    let (_, lines) = feed(&mut d, json!({"jsonrpc":"2.0","id":2,"error":{"code":429,"message":"Rate limit exceeded. Try again later."}}));
    assert!(d.ended && !d.session_missing);
    let snapshot = json!({"resultError":lines[0]["error"]});
    assert_eq!(super::super::capacity_reason(&snapshot, ""), Some("RESOURCE_EXHAUSTED"));
}

#[test]
fn the_tool_is_named_by_its_call_id() {
    for (id, kind, name) in [
        ("mcp_cvpeer_1_send__abc", "other", "mcp_cvpeer_1_send"),
        ("write_file-1798012286929-3", "edit", "write_file"),
        ("abc123", "execute", "run_shell_command"),
        ("abc123", "", "tool"),
    ] {
        assert_eq!(tool_name(id, kind), name, "{id}");
    }
}

/// Gemini CLI 0.68 with an ended Google sign-in waits for a new one instead of
/// answering: the turn fails, and does not wait with it.
#[test]
fn a_session_that_never_opens_ends_the_turn() {
    for resume in [None, Some("past")] {
        let mut d = dialogue(resume);
        feed(&mut d, json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}));
        assert!(!d.timed_out());
        assert_eq!(d.client.expire_timeouts(Instant::now() + SESSION_WAIT + Duration::from_secs(1)).len(), 1);
    }
}
