//! What the owner of a run lets happen to it, in which order, and how the run is closed.
include!("support/run_runtime.rs");
use std::sync::mpsc::{channel, Receiver, Sender};

/// Answers a tool with the next prepared answer, and only once the test lets it.
struct Tools {
    entered: Mutex<Sender<String>>,
    answers: Mutex<Receiver<AgentResult<Value>>>,
}
impl NativeEffectOwner for Tools {
    fn execute(&self, _: &AgentContext, _: &RunScope, request: &NativeToolRequest) -> AgentResult<NativeEffectResult> {
        self.entered.lock().unwrap().send(request.tool_call_id.clone()).unwrap();
        self.answers.lock().unwrap().recv().expect("a prepared answer").map(NativeEffectResult::Output)
    }
}
struct Desk {
    _temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    run: String,
    entered: Receiver<String>,
    answers: Sender<AgentResult<Value>>,
}
impl Desk {
    fn new() -> Self {
        let (temp, mut rt, ctx, first, _) = execution_fixture(Arc::new(CompletedActor), false);
        let (enter, entered) = channel();
        let (answers, prepared) = channel();
        Arc::get_mut(&mut rt).unwrap().services.effects = Arc::new(Tools { entered: Mutex::new(enter), answers: Mutex::new(prepared) });
        let workspace = rt.state(&ctx, &first).unwrap().try_value().unwrap()["workspace"].clone();
        let run = rt.admit(&ctx, &json!({"action":"start_run","admissionKey":"owner-rules","serverRunId":"run_owner_rules","workspace":workspace})).unwrap().run_id;
        Self { _temp: temp, rt, ctx, run, entered, answers }
    }
    fn act(&self, body: Value) -> Result<Value, String> {
        self.rt.api_action(&self.ctx, &self.run, &body).map(|state| state.try_value().unwrap()).map_err(|error| error.code)
    }
    fn ask(&self, id: &str, capability: &str, input: Value) -> Result<Value, String> {
        self.act(json!({"action":"request_tool","toolCallId":id,"capabilityId":capability,"providerId":"fixture","toolInput":input}))
    }
    fn write(&self, id: &str, path: &str) {
        self.ask(id, "fs.write_file", json!({"relativePath":path,"content":"new"})).unwrap();
    }
    fn go(&self) -> Value {
        self.act(json!({"action":"run_next_actions"})).unwrap()
    }
    fn cancel(&self) -> Value {
        self.act(json!({"action":"request_cancel","autoCancelIfSafe":true})).unwrap()
    }
    fn allow(&self, scope: &str, grant: &str) {
        let approval = self.state()["pendingApprovalIds"][0].clone();
        self.act(json!({"action":"grant_approval","approvalId":approval,"scope":scope,"grant":grant,"batched":grant == "batch"})).unwrap();
    }
    fn state(&self) -> Value {
        self.rt.state(&self.ctx, &self.run).unwrap().try_value().unwrap()
    }
    fn events(&self) -> Vec<Value> {
        self.rt.store.read_run(&self.run).unwrap()
    }
    fn kinds(&self) -> Vec<String> {
        self.events().iter().map(|event| event["kind"].as_str().unwrap().to_owned()).collect()
    }
    fn count(&self, kind: &str) -> usize {
        self.kinds().iter().filter(|one| *one == kind).count()
    }
    fn tool(&self, id: &str) -> Value {
        self.state()["toolCalls"].as_array().unwrap().iter().find(|tool| tool["toolCallId"] == id).unwrap().clone()
    }
    fn settled(&self) -> Value {
        wait_settled(&self.rt, &self.ctx, &self.run);
        let check = codevalanche_agent_runtime::kernel::validate_log(&self.events());
        assert_eq!(check["ok"], true, "{check}");
        self.state()
    }
    fn started(&self, id: &str) {
        assert_eq!(self.entered.recv_timeout(std::time::Duration::from_secs(10)).unwrap(), id);
        assert_eq!(self.tool(id)["status"], "running");
    }
}

#[test]
fn a_decision_needs_its_waiting_request_and_a_denial_closes_the_run() {
    let desk = Desk::new();
    desk.write("write", "app/page.tsx");
    assert_eq!(desk.go()["status"], "waiting_approval");
    let asked = desk.events().last().unwrap().clone();
    assert_eq!(asked["kind"], "approval.requested");
    let before = desk.events();
    let decide = |id: &Value, scope: &str, grant: &str| desk.act(json!({"action":"grant_approval","approvalId":id,"scope":scope,"grant":grant}));
    for grant in ["auto", "deny"] {
        assert_eq!(decide(&json!("approval_missing"), "fs.write", grant).unwrap_err(), "codevalanche_agent_approval_not_pending");
        assert_eq!(decide(&asked["payload"]["approvalId"], "terminal.exec", grant).unwrap_err(), "codevalanche_agent_approval_scope_mismatch");
    }
    assert_eq!(desk.events(), before);
    assert!(desk.entered.try_recv().is_err(), "a tool ran before its answer");

    decide(&asked["payload"]["approvalId"], "fs.write", "deny").unwrap();
    let state = desk.settled();
    assert_eq!((&state["status"], &state["permissionSnapshot"]), (&json!("failed"), &json!([])));
    let events = desk.events();
    let kinds = desk.kinds();
    assert_eq!(kinds[kinds.len() - 3..], ["approval.rejected", "tool.failed", "run.failed"]);
    let denied = &events[events.len() - 3]["payload"];
    assert_eq!(denied["grant"], "deny");
    for field in ["approvalId", "scope", "boundary", "toolCallId", "capabilityId", "providerId", "riskKey"] {
        assert_eq!(denied[field], asked["payload"][field], "{field}");
    }
    assert_eq!(events[events.len() - 2]["payload"]["error"]["code"], "run_failed_before_tool_start");
    assert_eq!(events[events.len() - 1]["payload"]["reason"], "approval_rejected:fs.write");
    assert!(desk.entered.try_recv().is_err(), "a denied tool ran");
}

#[test]
fn an_allowed_write_is_for_that_file_only() {
    let desk = Desk::new();
    desk.write("first", "app/page.tsx");
    desk.go();
    desk.allow("fs.write", "batch");
    desk.answers.send(Ok(json!({"written":true}))).unwrap();
    desk.settled();
    assert_eq!(desk.entered.try_recv().unwrap(), "first");
    assert_eq!(desk.tool("first")["status"], "resolved");
    desk.write("other", "app/other.tsx");
    desk.go();
    let state = desk.settled();
    assert_eq!(state["status"], "failed");
    assert_eq!(desk.tool("other")["error"]["code"], "fs_write_requires_approval");
    assert_eq!(desk.count("approval.requested"), 1);
    assert!(desk.entered.try_recv().is_err(), "the other file was written");
}

#[test]
fn a_run_holds_one_terminal_command_at_a_time() {
    let desk = Desk::new();
    let command = |id: &str| desk.ask(id, "terminal.exec", json!({"command":"npm test","shell":"powershell"}));
    let busy = |second: &str| {
        let before = desk.events();
        assert_eq!(command(second).unwrap_err(), "terminal_session_busy");
        assert_eq!(desk.events(), before);
    };
    command("terminal_1").unwrap();
    busy("terminal_2");
    assert_eq!(desk.go()["status"], "waiting_approval");
    busy("terminal_2");
    desk.allow("terminal.exec", "auto");
    desk.started("terminal_1");
    busy("terminal_2");
    // A Stop does not end the command: the run closes once the command has answered.
    let stopping = desk.cancel();
    assert_eq!((&stopping["status"], desk.count("run.cancelled")), (&json!("cancel_requested"), 0));
    desk.answers.send(Ok(json!({"exitCode":0}))).unwrap();
    assert_eq!(desk.settled()["status"], "cancelled");
    assert_eq!(desk.kinds()[desk.kinds().len() - 2..], ["tool.resolved", "run.cancelled"]);

    let desk = Desk::new();
    let command = |id: &str| desk.ask(id, "terminal.exec", json!({"command":"npm test","shell":"powershell"}));
    command("terminal_1").unwrap();
    desk.go();
    desk.allow("terminal.exec", "auto");
    desk.answers.send(Ok(json!({"exitCode":0}))).unwrap();
    desk.settled();
    command("terminal_2").expect("the first command is over");
    // Another kind of tool never waits for the terminal.
    desk.ask("read", "fs.read_file", json!({"relativePath":"package.json"})).expect("a file can be read beside a command");
}

#[test]
fn a_tool_asked_twice_to_run_runs_once_and_a_stop_waits_for_its_answer() {
    for answer in [Ok(json!({"content":"ok"})), Err(AgentError::new(500, "read_failed", "read failed"))] {
        let failed = answer.is_err();
        let desk = Desk::new();
        desk.write("write", "app/page.tsx");
        desk.go();
        desk.allow("fs.write", "auto");
        desk.started("write");
        desk.go();
        assert_eq!(desk.count("tool.started"), 1);
        assert_eq!(desk.act(json!({"action":"finish_run"})).unwrap_err(), format!("run_has_pending_actions:{}", desk.run));
        assert_eq!(desk.cancel()["status"], "cancel_requested");
        assert_eq!(desk.count("run.cancelled"), 0);
        assert!(desk.act(json!({"action":"finish_run"})).is_err());
        desk.answers.send(answer).unwrap();
        let state = desk.settled();
        assert_eq!((&state["status"], &state["cancelRequested"]), (&json!("cancelled"), &json!(false)));
        assert_eq!(desk.kinds()[desk.kinds().len() - 2..], [if failed { "tool.failed" } else { "tool.resolved" }, "run.cancelled"]);
        assert_eq!((desk.count("run.failed"), desk.count("run.finished")), (0, 0));
        assert!(desk.entered.try_recv().is_err(), "the tool ran twice");
    }
}

#[test]
fn a_failed_tool_closes_the_run() {
    let desk = Desk::new();
    desk.write("write", "app/page.tsx");
    desk.go();
    desk.allow("fs.write", "auto");
    desk.answers.send(Err(AgentError::new(500, "provider_execution_failed", "provider crashed with OPENAI_API_KEY=sk-secret"))).unwrap();
    let state = desk.settled();
    assert_eq!(state["status"], "failed");
    assert!(state["finishedAt"].is_string(), "{state}");
    assert_eq!(desk.kinds()[desk.kinds().len() - 2..], ["tool.failed", "run.failed"]);
    let error = desk.tool("write")["error"].clone();
    assert_eq!(error["code"], "provider_execution_failed");
    // The key is known only by its name, and is in none of the records.
    assert!(error["message"].as_str().unwrap().starts_with("provider crashed with OPENAI_API_KEY=…[masked·"), "{error}");
    assert!(!json!(desk.events()).to_string().contains("sk-secret"));
}

#[test]
fn a_run_ends_only_with_nothing_left_and_never_changes_after_its_end() {
    let desk = Desk::new();
    let finish = || desk.act(json!({"action":"finish_run"}));
    finish().unwrap();
    let ended = desk.events();
    let refused = format!("run_terminal:{}:run.finished", desk.run);
    for body in [
        json!({"action":"request_tool","toolCallId":"late","capabilityId":"fs.read_file","providerId":"fixture","toolInput":{"relativePath":"a"}}),
        json!({"action":"grant_approval","approvalId":"late","scope":"fs.write"}),
        json!({"action":"grant_approval","approvalId":"late","scope":"fs.write","grant":"deny"}),
        json!({"action":"request_cancel","reason":"too_late"}),
        json!({"action":"record_external_diff_decided","decision":{"approvalId":"late","toolCallId":"late","artifactId":"late","result":"rejected","decision":"reject"}}),
        json!({"action":"record_budget_updated","budget":{"budgetId":"tokens","metric":"tokens","current":1,"limit":10,"severity":"info"}}),
        json!({"action":"record_evidence","evidence":{"toolCallId":"late","capabilityId":"fs.read_file","providerId":"fixture","kind":"summary","content":"late"}}),
        json!({"action":"finish_run"}),
        json!({"action":"run_next_actions"}),
    ] {
        assert_eq!(desk.act(body.clone()).unwrap_err(), refused, "{body}");
    }
    assert_eq!(desk.events(), ended);
    assert_eq!(desk.state()["status"], "finished");

    // Waiting for an answer is work left.
    let desk = Desk::new();
    desk.write("write", "app/page.tsx");
    let pending = format!("run_has_pending_actions:{}", desk.run);
    assert_eq!(desk.act(json!({"action":"finish_run"})).unwrap_err(), pending);
    desk.go();
    assert_eq!(desk.act(json!({"action":"finish_run"})).unwrap_err(), pending);
    assert_eq!(desk.count("run.finished"), 0);
}

#[test]
fn a_failure_or_a_stop_during_the_first_tool_keeps_the_second_from_running() {
    for stop in [false, true] {
        let desk = Desk::new();
        desk.write("first", "app/page.tsx");
        desk.write("second", "app/other.tsx");
        desk.go();
        for _ in 0..2 {
            desk.allow("fs.write", "auto");
        }
        desk.started("first");
        if stop {
            desk.cancel();
        }
        desk.answers.send(if stop { Ok(json!({"written":true})) } else { Err(AgentError::new(500, "first_failed", "first failed")) }).unwrap();
        desk.settled();
        assert!(desk.entered.try_recv().is_err(), "the second tool ran");
        assert_eq!(desk.tool("first")["status"], if stop { "resolved" } else { "failed" });
        // The run is closed at once, with the tool that never started ended too.
        let (end, code) = if stop { ("run.cancelled", "run_cancelled_before_tool_start") } else { ("run.failed", "run_failed_before_tool_start") };
        assert_eq!(desk.kinds()[desk.kinds().len() - 2..], ["tool.failed", end]);
        assert_eq!(desk.state()["status"], if stop { "cancelled" } else { "failed" });
        assert_eq!((&desk.tool("second")["status"], &desk.tool("second")["error"]["code"]), (&json!("failed"), &json!(code)));
        assert_eq!(desk.state()["pendingApprovalIds"], json!([]));
        assert_eq!(desk.act(json!({"action":"finish_run"})).unwrap_err(), format!("run_terminal:{}:{end}", desk.run));
        assert_eq!((desk.count(end), desk.count("run.finished")), (1, 0));
    }
}

#[test]
fn a_tool_that_fails_after_a_stop_ends_the_run_as_stopped() {
    let desk = Desk::new();
    desk.write("write", "app/page.tsx");
    desk.go();
    desk.allow("fs.write", "auto");
    desk.started("write");
    desk.cancel();
    desk.answers.send(Err(AgentError::new(500, "first_failed", "first failed"))).unwrap();
    assert_eq!(desk.settled()["status"], "cancelled");
    let kinds = desk.kinds();
    assert_eq!(kinds[kinds.len() - 3..], ["run.cancel.requested", "tool.failed", "run.cancelled"]);
    assert_eq!((desk.count("run.failed"), desk.count("tool.resolved")), (0, 0));
}

#[test]
fn looking_at_a_run_writes_nothing_into_it() {
    let desk = Desk::new();
    desk.write("write", "app/page.tsx");
    desk.go();
    let look = |desk: &Desk| {
        let (events, state) = (desk.events(), desk.state());
        assert_eq!(state, codevalanche_agent_runtime::kernel::replay(&events).unwrap());
        assert_eq!(desk.state(), state);
        assert_eq!(desk.events(), events);
    };
    look(&desk);
    // A run that failed and was never closed: an older version could leave one.
    let asked = desk.events().last().unwrap()["payload"].clone();
    let mut denied = asked.clone();
    denied["grant"] = json!("deny");
    denied["reason"] = json!("operator declined");
    desk.rt.store.append(&desk.run, "approval.rejected", &denied, &desk.ctx.now).unwrap();
    look(&desk);
    let state = desk.state();
    assert_eq!((&state["status"], &state["failedReason"], &state["finishedAt"]), (&json!("failed"), &json!("approval_rejected:fs.write"), &Value::Null));
    assert_eq!(desk.tool("write")["status"], "requested");
    // Asking to end it is what closes it, once and as failed.
    let refused = format!("run_terminal:{}:run.failed", desk.run);
    for _ in 0..2 {
        assert_eq!(desk.act(json!({"action":"finish_run"})).unwrap_err(), refused);
    }
    let kinds = desk.kinds();
    assert_eq!(kinds[kinds.len() - 3..], ["approval.rejected", "tool.failed", "run.failed"]);
    let events = desk.events();
    assert_eq!(events[events.len() - 2]["payload"]["error"]["code"], "run_failed_before_tool_start");
    assert_eq!(events[events.len() - 1]["payload"]["reason"], "approval_rejected:fs.write");
    desk.settled();
}

#[test]
fn a_command_has_one_risk_name_however_its_folder_is_written() {
    use codevalanche_agent_runtime::runtime::policy::terminal_risk_key;
    let name = |command: &str, cwd: &str, root: &str| terminal_risk_key(&json!({"command":command,"cwd":cwd,"shell":"powershell","workspaceRoot":root}));
    let command = "NPM   install left-pad";
    let first = name(command, "C:/Repo", "C:/Repo");
    assert_eq!(name(command, "C:\\Repo\\", "C:\\Repo"), first);
    assert!(first.starts_with("terminal:local:powershell:.:npm:"), "{first}");
    assert!(name(command, "C:/Repo/packages/app", "C:/Repo").starts_with("terminal:local:powershell:packages/app:npm:"));
    assert_ne!(name("npm install right-pad", "C:/Repo", "C:/Repo"), first);
}

#[test]
fn an_answer_fits_only_the_action_it_was_given_for() {
    use codevalanche_agent_runtime::runtime::policy::{context_failure, provider_context};
    let desk = Desk::new();
    desk.write("write", "app/page.tsx");
    desk.go();
    let (state, tool) = (desk.state(), desk.tool("write"));
    let refused = |context: &Value| context_failure(&state, &tool, context);
    assert!(!refused(&provider_context(&state, &tool, &desk.events())).is_null(), "nobody answered yet");
    desk.allow("fs.write", "batch");
    let given = provider_context(&state, &tool, &desk.events());
    assert!(refused(&given).is_null(), "{given}");
    let key = given["oneTimeGrants"][0]["key"].as_object().unwrap().clone();
    assert!(key.contains_key("boundary") && key.contains_key("riskKey") && key.contains_key("toolId"), "{key:?}");
    for field in key.keys() {
        let mut other = given.clone();
        other["oneTimeGrants"][0]["key"][field] = json!("other");
        assert!(!refused(&other).is_null(), "{field}");
    }
    let mut denied = given.clone();
    denied["oneTimeGrants"][0]["decision"] = json!("deny");
    assert!(!refused(&denied).is_null());
}

#[test]
fn a_tool_request_sent_again_is_the_same_one_only_when_it_asks_for_the_same_thing() {
    let desk = Desk::new();
    let input = json!({"relativePath":"a","a":1,"a\u{200b}":2,"\u{e1}":{"x":1,"y":2},"a\u{301}":3});
    desk.ask("read", "fs.read_file", input.clone()).unwrap();
    // The same words in another order: an accepted request whose answer was lost.
    let turned: Value = serde_json::from_str("{\"a\u{301}\":3,\"\u{e1}\":{\"y\":2,\"x\":1},\"a\u{200b}\":2,\"a\":1,\"relativePath\":\"a\"}").unwrap();
    desk.ask("read", "fs.read_file", turned).unwrap();
    let mut with_null = input.clone();
    with_null["more"] = Value::Null;
    let mut other = input.clone();
    other["relativePath"] = json!("b");
    for (capability, provider, input) in [
        ("fs.list_dir", "fixture", input.clone()),
        ("fs.read_file", "another", input.clone()),
        ("fs.read_file", "fixture", other),
        ("fs.read_file", "fixture", with_null),
    ] {
        let refused = desk.act(json!({"action":"request_tool","toolCallId":"read","capabilityId":capability,"providerId":provider,"toolInput":input}));
        assert_eq!(refused.unwrap_err(), "tool_request_conflict", "{capability} {provider}");
    }
    assert_eq!(desk.count("tool.requested"), 1);
}

#[test]
fn a_tool_request_sent_twice_at_once_is_written_once() {
    let desk = Desk::new();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| {
                barrier.wait();
                let body = json!({"action":"request_tool","toolCallId":"read","capabilityId":"fs.read_file","providerId":"fixture","toolInput":{"relativePath":"a"}});
                desk.rt.api_action(&desk.ctx, &desk.run, &body).map(|_| ()).unwrap();
            });
        }
    });
    assert_eq!(desk.count("tool.requested"), 1);
}
