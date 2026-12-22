use codevalanche_voice::dialogue;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}
/// The live TypeScript oracle (the speech projection still exists in TS).
fn oracle(request: Value) -> Value {
    node("tests/voice/fn4a-voice-adapter-oracle.mts", &request)
}

fn node(script: &str, request: &Value) -> Value {
    let mut child =
        Command::new(std::env::var_os("FN4A_NODE_EXE").map_or_else(
            || root().join("scratchpad/fn4a-tools/node-v24.18.1-win-x64/node.exe"),
            PathBuf::from,
        ))
            .arg(script)
            .current_dir(root())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

/// The TypeScript voice dialogue these tests were written against was removed
/// in b53deec15 (11 Nov 2026 note): its answers are kept in
/// tests/voice/fixtures/, recorded from b53deec15^ with
/// FN4A_RECORD_TS_ORACLE=1 while those files were put back for the run. The
/// Rust module stays held to them; a changed case list fails here until it is
/// recorded again from the old TypeScript.
fn recorded(name: &str, script: &str, request: Value) -> Value {
    let fixture = root().join(format!("tests/voice/fixtures/fn4a-voice-{name}-ts-oracle.json"));
    if std::env::var("FN4A_RECORD_TS_ORACLE").as_deref() == Ok("1") {
        let response = node(script, &request);
        std::fs::create_dir_all(fixture.parent().unwrap()).unwrap();
        std::fs::write(
            &fixture,
            serde_json::to_string_pretty(&json!({"request":request,"response":response})).unwrap() + "\n",
        )
        .unwrap();
        return response;
    }
    let kept: Value = serde_json::from_slice(&std::fs::read(&fixture).unwrap_or_else(|error| {
        panic!("{}: {error}", fixture.display())
    }))
    .unwrap();
    assert_eq!(kept["request"], request, "the cases changed: record {name} again from the old TypeScript");
    kept["response"].clone()
}

#[test]
fn dialogue_decisions_and_user_authority_match_the_actual_ts_controller() {
    let pending = json!({"targetRunId":"worker-1","expiresAt":"1970-01-01T00:00:30.000Z"});
    let mut cases = vec![
        json!({"raw":"```json\n{\"reply\":\" Ready \",\"action\":\"none\"}\n```"}),
        json!({"raw":"{\"reply\":\"Ready\",\"action\":[\"submit\"]}"}),
        json!({"raw":"{\"reply\":\"\",\"action\":\"none\"}"}),
        json!({"raw":"{\"reply\":\"Ready\",\"action\":\"execute\"}"}),
        json!({"raw":"[1,2,3]"}),
        json!({"raw":format!("{{\"reply\":\"{}\",\"action\":\"none\"}}","😀".repeat(501))}),
    ];
    for proposed in ["none", "submit", "steer", "cancel"] {
        for text in [
            "What is it doing now?",
            "Fix the compiler error",
            "Please update the worker",
            "Create a new task",
            "Cancel the current worker task",
            "Stop talking",
            "Do not cancel the work",
            "Cancel the work?",
            "\"Cancel the task\"",
            "Yes",
            "ſtop the task",
            "Please\u{feff}cancel the current run",
        ] {
            cases.push(
                json!({"proposed":proposed,"text":text,"pending":pending,"targetRunId":"worker-1"}),
            );
        }
    }
    cases.push(
        json!({"proposed":"none","text":"yes","pending":pending,"targetRunId":"other-worker"}),
    );
    let expected = recorded("dialogue", "tests/voice/fn4a-voice-adapter-oracle.mts", json!({"op":"dialogue","nowMs":1000,"cases":cases}));
    for (input, want) in cases.iter().zip(expected.as_array().unwrap()) {
        if let Some(raw) = input["raw"].as_str() {
            match dialogue::parse_decision(raw) {
                Ok(value) => {
                    assert_eq!(want["ok"], true, "{input}");
                    assert_eq!(value, want["value"], "{input}")
                }
                Err(error) => {
                    assert_eq!(want["ok"], false, "{input}");
                    assert_eq!(error.message, want["error"].as_str().unwrap(), "{input}")
                }
            }
        } else {
            assert_eq!(
                dialogue::authorize_action(
                    &input["proposed"],
                    input["text"].as_str().unwrap(),
                    input.get("pending"),
                    input["targetRunId"].as_str(),
                    1000
                ),
                want["value"].as_str().unwrap(),
                "{input}"
            );
        }
    }
}

use std::{collections::BTreeMap, sync::atomic::AtomicBool};
struct MemoryHost {
    sessions: BTreeMap<String, Value>,
    conversations: BTreeMap<String, Value>,
    runs: BTreeMap<String, (Value, Vec<Value>)>,
    ids: usize,
    calls: Vec<Value>,
    actor: dialogue::Actor,
    close_on_preload: bool,
    clear_turns_on_preload: bool,
}
impl Default for MemoryHost {
    fn default() -> Self {
        Self {
            sessions: BTreeMap::new(),
            conversations: BTreeMap::from([(
                "main".into(),
                json!({"id":"main","modelId":"anthropic-cli:claude-sonnet-5"}),
            )]),
            runs: BTreeMap::new(),
            ids: 0,
            calls: vec![],
            actor: dialogue::Actor {
                tenant_id: "test-tenant".into(),
                user_id: "test-user".into(),
            },
            close_on_preload: false,
            clear_turns_on_preload: false,
        }
    }
}
impl dialogue::Host for MemoryHost {
    type ControlTicket = Value;
    fn actor(&self) -> dialogue::Actor {
        self.actor.clone()
    }
    fn now_ms(&self) -> i64 {
        1000
    }
    fn new_uuid(&mut self) -> String {
        self.ids += 1;
        format!("00000000-0000-4000-8000-{:012}", self.ids)
    }
    fn workspace(&mut self, id: &str) -> dialogue::Outcome<Value> {
        Ok(json!({"id":id,"rootDir":"C:/fn4a-generated-workspace"}))
    }
    fn conversation(&mut self, _workspace: &str, id: &str) -> dialogue::Outcome<Option<Value>> {
        Ok(self.conversations.get(id).cloned())
    }
    fn read_session(&mut self, id: &str) -> dialogue::Outcome<Option<Value>> {
        Ok(self.sessions.get(id).cloned())
    }
    fn transact<T>(
        &mut self,
        id: &str,
        update: impl FnOnce(&mut Self, Option<Value>) -> dialogue::Outcome<(Value, T)>,
    ) -> dialogue::Outcome<T> {
        let current = self.sessions.get(id).cloned();
        let (next, result) = update(self, current)?;
        self.sessions.insert(id.into(), next);
        Ok(result)
    }
    fn create_child(&mut self, input: &Value) -> dialogue::Outcome<()> {
        let id = input["conversationId"].as_str().unwrap();
        self.conversations.insert(id.into(),json!({"id":id,"modelId":input["modelId"],"internalVoiceParentConversationId":input["parentConversationId"]}));
        Ok(())
    }
    fn run(&mut self, id: &str) -> dialogue::Outcome<(Value, Vec<Value>)> {
        self.runs
            .get(id)
            .cloned()
            .ok_or_else(|| dialogue::Error::new("voice_dialogue_run_missing", 404))
    }
    fn preload_control(
        &mut self,
        action: &str,
        target: &str,
        text: &str,
        utterance: &str,
        _cancelled: &AtomicBool,
    ) -> dialogue::Outcome<Value> {
        let ticket = json!({"action":action,"target":target,"text":text,"utteranceId":utterance});
        self.calls.push(json!({"kind":"preload","ticket":ticket}));
        if self.close_on_preload {
            for session in self.sessions.values_mut() {
                session["closed"] = json!(true);
            }
        }
        if self.clear_turns_on_preload {
            for session in self.sessions.values_mut() {
                session["turns"] = json!([]);
            }
        }
        Ok(ticket)
    }
    fn dispatch_control(&mut self, ticket: Value) -> dialogue::Outcome<bool> {
        self.calls.push(json!({"kind":"dispatch","ticket":ticket}));
        Ok(true)
    }
}
const SESSION: &str = "11111111-1111-4111-8111-111111111111";
fn choice() -> Value {
    json!({"connectionId":"fixture-connection","driverId":"anthropic-cli","modelId":"claude-sonnet-5","harnessId":"claude-code"})
}
fn prepare_input(utterance: &str, text: &str) -> Value {
    json!({"action":"prepare","workspaceId":"workspace-1","parentConversationId":"main","selectedModelId":"anthropic-cli:claude-sonnet-5","modelChoice":choice(),"sessionId":SESSION,"utteranceId":utterance,"text":text})
}
fn voice_run(host: &mut MemoryHost, id: &str, utterance: &str, answer: &str) {
    let session = &host.sessions[SESSION];
    let turn = session["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|turn| turn["utteranceId"] == utterance)
        .unwrap();
    let run = json!({"status":"finished","finishedAt":"1970-01-01T00:00:01.000Z","actor":{"id":"test-user"},"workspace":{"id":"workspace-1","rootRef":"local:C:/fn4a-generated-workspace","conversationId":session["conversationId"]},"engine":{"selectedModelId":"anthropic-cli:claude-sonnet-5","modelChoice":choice()},"toolCalls":[{"toolCallId":"voice-tool","capabilityId":"external_agent.run","status":"resolved","output":{"assistantMessage":answer}}]});
    let events = vec![
        json!({"kind":"run.started","payload":{}}),
        json!({"kind":"tool.requested","payload":{"toolCallId":"voice-tool","capabilityId":"external_agent.run","input":{"prompt":turn["prompt"],"displayPrompt":turn["prompt"]}}}),
    ];
    host.runs.insert(id.into(), (run, events));
}
fn worker_run(host: &mut MemoryHost) {
    host.runs.insert("worker-1".into(),(json!({"status":"running","actor":{"id":"test-user"},"workspace":{"id":"workspace-1","rootRef":"local:C:/fn4a-generated-workspace","conversationId":"main"},"engine":{"selectedModelId":"anthropic-cli:claude-sonnet-5","modelChoice":choice()},"toolCalls":[]}),vec![json!({"kind":"run.started","payload":{}})]));
}
fn handle(host: &mut MemoryHost, input: Value) -> dialogue::Outcome<Value> {
    dialogue::handle(host, &input, &AtomicBool::new(false))
}

#[test]
fn transactional_dialogue_prepares_completes_replays_and_tracks_heard_prefixes() {
    let mut host = MemoryHost::default();
    let prepared = handle(&mut host, prepare_input("u1", "Hi")).unwrap();
    assert_eq!(prepared["prompt"], prepared["displayPrompt"]);
    assert_eq!(
        serde_json::from_str::<Value>(prepared["prompt"].as_str().unwrap()).unwrap(),
        json!({"format":"codevalanche.voice_dialogue.prompt.v1","sessionId":SESSION,"utteranceId":"u1","text":"Hi","authoritativeWorkerSnapshot":{"status":"none"},"heardHistory":[]})
    );
    voice_run(
        &mut host,
        "voice-1",
        "u1",
        r#"{"reply":"**Ready** now.","action":"none"}"#,
    );
    let complete =
        json!({"action":"complete","sessionId":SESSION,"utteranceId":"u1","runId":"voice-1"});
    let reply = handle(&mut host, complete.clone()).unwrap();
    assert_eq!(reply["text"], "**Ready** now.");
    assert_eq!(reply, handle(&mut host, complete).unwrap());
    let heard = json!({"action":"heard","sessionId":SESSION,"replyId":reply["replyId"],"sequence":1,"completedText":"Ready","interrupted":true});
    handle(&mut host, heard.clone()).unwrap();
    let mut forged = heard.clone();
    forged["sequence"] = json!(2);
    forged["completedText"] = json!("Other");
    assert_eq!(
        handle(&mut host, forged).unwrap_err().message,
        "voice_dialogue_heard_not_prefix"
    );
    let mut stale = heard;
    stale["sequence"] = json!(0);
    stale["completedText"] = json!("forged");
    handle(&mut host, stale).unwrap();
    assert_eq!(host.sessions[SESSION]["turns"][0]["heardText"], "Ready");
    handle(&mut host, json!({"action":"close","sessionId":SESSION})).unwrap();
    assert_eq!(
        handle(&mut host, prepare_input("u2", "Hi"))
            .unwrap_err()
            .message,
        "voice_dialogue_session_closed"
    );
}

#[test]
fn worker_cancellation_requires_confirmation_and_locked_latest_turn_admission() {
    for close_on_preload in [false, true] {
        let mut host = MemoryHost::default();
        worker_run(&mut host);
        let mut prepare = prepare_input("u1", "Cancel the current worker task");
        prepare["workerRunId"] = json!("worker-1");
        handle(&mut host, prepare).unwrap();
        voice_run(
            &mut host,
            "voice-1",
            "u1",
            r#"{"reply":"Stopping","action":"cancel"}"#,
        );
        let reply = handle(
            &mut host,
            json!({"action":"complete","sessionId":SESSION,"utteranceId":"u1","runId":"voice-1"}),
        )
        .unwrap();
        assert_eq!(reply["text"], "I will stop the work. Confirm?");
        assert!(host.calls.is_empty());
        handle(&mut host, prepare_input("u2", "Yes")).unwrap();
        voice_run(
            &mut host,
            "voice-2",
            "u2",
            r#"{"reply":"Confirmed","action":"none"}"#,
        );
        host.close_on_preload = close_on_preload;
        let reply = handle(
            &mut host,
            json!({"action":"complete","sessionId":SESSION,"utteranceId":"u2","runId":"voice-2"}),
        )
        .unwrap();
        assert_eq!(
            reply["text"],
            if close_on_preload {
                "I couldn't confirm that the work stopped."
            } else {
                "The work has stopped."
            }
        );
        assert_eq!(
            host.calls
                .iter()
                .filter(|call| call["kind"] == "dispatch")
                .count(),
            if close_on_preload { 0 } else { 1 }
        );
    }
}

#[test]
fn bounded_dialogue_history_retires_retries_and_refuses_forged_owner_and_run() {
    let mut host = MemoryHost::default();
    for i in 0..18 {
        handle(&mut host, prepare_input(&format!("u{i}"), "Hello")).unwrap();
    }
    assert_eq!(
        host.sessions[SESSION]["turns"].as_array().unwrap().len(),
        12
    );
    assert_eq!(
        host.sessions[SESSION]["retiredUtteranceIds"]
            .as_array()
            .unwrap()
            .len(),
        6
    );
    assert_eq!(
        handle(&mut host, prepare_input("u0", "Hello"))
            .unwrap_err()
            .message,
        "voice_dialogue_utterance_retired"
    );
    host.actor.user_id = "other-user".into();
    assert_eq!(
        handle(&mut host, json!({"action":"close","sessionId":SESSION}))
            .unwrap_err()
            .status,
        404
    );
    host.actor.user_id = "test-user".into();
    voice_run(
        &mut host,
        "voice-1",
        "u17",
        r#"{"reply":"Ready","action":"submit"}"#,
    );
    host.runs.get_mut("voice-1").unwrap().0["workspace"]["rootRef"] = json!("local:C:/forged");
    assert_eq!(
        handle(
            &mut host,
            json!({"action":"complete","sessionId":SESSION,"utteranceId":"u17","runId":"voice-1"})
        )
        .unwrap_err()
        .message,
        "voice_dialogue_run_mismatch"
    );
}

#[test]
fn an_evicted_pending_turn_refuses_control_without_panicking() {
    let mut host = MemoryHost::default();
    worker_run(&mut host);
    let mut input = prepare_input("u1", "Cancel the worker task");
    input["workerRunId"] = json!("worker-1");
    handle(&mut host, input).unwrap();
    voice_run(
        &mut host,
        "voice-1",
        "u1",
        r#"{"reply":"Stopping","action":"cancel"}"#,
    );
    handle(
        &mut host,
        json!({"action":"complete","sessionId":SESSION,"utteranceId":"u1","runId":"voice-1"}),
    )
    .unwrap();
    handle(&mut host, prepare_input("u2", "Yes")).unwrap();
    voice_run(
        &mut host,
        "voice-2",
        "u2",
        r#"{"reply":"Confirmed","action":"none"}"#,
    );
    host.clear_turns_on_preload = true;
    let error = handle(
        &mut host,
        json!({"action":"complete","sessionId":SESSION,"utteranceId":"u2","runId":"voice-2"}),
    )
    .unwrap_err();
    assert_eq!(error.message, "voice_dialogue_completion_conflict");
    assert_eq!(
        host.calls
            .iter()
            .filter(|call| call["kind"] == "dispatch")
            .count(),
        0
    );
}

#[test]
fn execution_context_admits_only_the_exact_owned_prompt_and_model_binding() {
    let mut host = MemoryHost::default();
    let prepared = handle(&mut host, prepare_input("u1", "Hi")).unwrap();
    let session = host.sessions[SESSION].clone();
    let base = json!({"input":{"prompt":prepared["prompt"],"displayPrompt":prepared["prompt"],"selectedModelId":prepared["selectedModelId"]},"policyContext":{"actor":{"id":"test-user"},"workspace":{"id":"workspace-1","rootRef":"local:C:/fn4a-generated-workspace","conversationId":prepared["conversationId"]},"modelChoice":choice()}});
    let mut cases = vec![json!({"session":session,"request":base})];
    let mut ordinary = base.clone();
    ordinary["policyContext"]["workspace"]["conversationId"] = json!("ordinary");
    cases.push(json!({"session":session,"request":ordinary}));
    let mut forged = base.clone();
    forged["input"]["displayPrompt"] = json!("forged");
    cases.push(json!({"session":session,"request":forged}));
    let mut actor = base.clone();
    actor["policyContext"]["actor"]["id"] = json!("other-user");
    cases.push(json!({"session":session,"request":actor}));
    let mut options = base.clone();
    options["policyContext"]["modelChoice"]["options"] = json!({"ignoredDescription":"extra"});
    cases.push(json!({"session":session,"request":options}));
    let mut closed = session.clone();
    closed["closed"] = json!(true);
    cases.push(json!({"session":closed,"request":base}));
    for metadata in [
        r#""\ud800""#.to_owned(),
        format!("{}0{}", "[".repeat(130), "]".repeat(130)),
    ] {
        let mut changed = session.clone();
        let original = prepared["prompt"].as_str().unwrap();
        let prompt = format!(
            "{},\"metadata\":{metadata}}}",
            &original[..original.len() - 1]
        );
        changed["turns"][0]["prompt"] = json!(prompt);
        let mut input = base.clone();
        input["input"]["prompt"] = json!(prompt);
        input["input"]["displayPrompt"] = json!(prompt);
        cases.push(json!({"session":changed,"request":input}));
    }
    let expected = recorded("context", "tests/voice/fn4a-voice-context-oracle.mts", json!({"cases":cases}));
    for (fixture, want) in cases.iter().zip(expected.as_array().unwrap()) {
        host.sessions
            .insert(SESSION.into(), fixture["session"].clone());
        match dialogue::execution_context(&mut host, &fixture["request"]) {
            Ok(value) => {
                assert_eq!(want["ok"], true, "{fixture}");
                assert_eq!(json!(value), want["value"])
            }
            Err(error) => {
                assert_eq!(want["ok"], false, "{fixture}");
                assert_eq!(error.message, want["error"].as_str().unwrap())
            }
        }
    }
}

#[test]
fn spoken_markdown_projection_matches_ts_for_fences_tables_unicode_and_sentence_limits() {
    let cases = vec![
        json!({"markdown":"","maxChars":1200}),
        json!({"markdown":"She's `speaking` – **clearly**.","maxChars":1200}),
        json!({"markdown":"# Heading\n\nHello world!\n\n- one\n- two","maxChars":1200}),
        json!({"markdown":"```js\nconst x = 1;\n```\n\nAfter.","maxChars":1200}),
        json!({"markdown":"~~~\n```\n~~~","maxChars":1200}),
        json!({"markdown":"![Alt](https://example.test/img) [Link](https://example.test/a)","maxChars":1200}),
        json!({"markdown":"| Name | Value |\n|:---|---:|\n| Alpha | Beta |","maxChars":1200}),
        json!({"markdown":"> A note.\n\nhttps://example.test/path).","maxChars":1200}),
        json!({"markdown":"١. Unicode list marker should stay.","maxChars":1200}),
        json!({"markdown":"First sentence. Second sentence continues.","maxChars":20}),
        json!({"markdown":"abcdef","maxChars":3}),
        json!({"markdown":"**bold** __also__ *word* _word_","maxChars":0}),
        json!({"markdown":"\u{0085} retain \u{feff} whitespace.","maxChars":1200}),
    ];
    let expected = oracle(json!({"op":"speech","cases":cases}));
    for (input, want) in cases.iter().zip(expected.as_array().unwrap()) {
        assert_eq!(
            dialogue::prepare_speech_text(
                input["markdown"].as_str().unwrap(),
                input["maxChars"].as_u64().unwrap() as usize
            ),
            want.as_str().unwrap(),
            "{input}"
        );
    }
}
