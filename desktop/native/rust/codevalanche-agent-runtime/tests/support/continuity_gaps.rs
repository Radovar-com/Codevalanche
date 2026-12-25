//! What a model still knows when the turn before it was cut short, waited in
//! the queue, opened with a file path, or came from an imported chat. The real
//! history reader, prompt builder and delivery receipts, turn after turn.
use super::*;

const CLAUDE_CLI: &str = "anthropic-cli";

#[path = "switch_receipt.rs"]
mod switch_receipt;

/// One chat, its plan sources and the model of the next turn.
struct Chat {
    _tmp: tempfile::TempDir,
    ctx: AgentContext,
    scope: RunScope,
    model: support::Model,
    sources: Arc<Sources>,
    request: NativeToolRequest,
    log: Conversation,
}
impl Chat {
    fn new() -> Self {
        let (tmp, ctx, scope, model, sources, mut request) = fixture(true, false);
        request.input["attachmentIds"] = json!([]);
        let log = Conversation {
            root: scope.workspace_root.clone(),
            ..Default::default()
        };
        Self {
            _tmp: tmp,
            ctx,
            scope,
            model,
            sources,
            request,
            log,
        }
    }
    /// The words that would reach `driver`'s process for this message.
    fn ask(&mut self, driver: &str, resume: bool, prompt: &str) -> (NativePlans, String) {
        let (plans, words, _) = self.prepare_turn(driver, resume, prompt);
        (plans, words)
    }

    fn prepare_turn(
        &mut self,
        driver: &str,
        resume: bool,
        prompt: &str,
    ) -> (NativePlans, String, NativeActorPlan) {
        let claude = driver == CLAUDE_CLI;
        let harness = if claude { "claude-code" } else { "codex" };
        let source = Arc::get_mut(&mut self.sources).unwrap();
        source.claude = claude;
        source.claude_session = CLAUDE;
        source.resume = resume;
        let choice = &mut self.model.facts.choice;
        choice.model_id = "fixture-model".into();
        choice.harness_id = harness.into();
        choice.driver_id = driver.into();
        choice.connection_id = format!("private-{driver}");
        self.request.run_id = format!("r-{}", self.log.runs.len());
        self.request.input["prompt"] = json!(prompt);
        self.request.input["displayPrompt"] = json!(prompt);
        self.request.input["nativePermission"]["contractId"] = json!(harness);
        let history = self
            .log
            .history(&self.model.facts.choice, &self.request.run_id);
        *source.history.lock().unwrap() = history;
        let plans = NativePlans::new(
            support::helper(),
            "1.1.83.1".into(),
            self.sources.clone() as Arc<dyn NativePlanSources>,
        );
        let plan = plans
            .prepare(&self.ctx, &self.scope, &self.model, &self.request)
            .unwrap();
        let words = match &plan {
            NativeActorPlan::Claude(plan) => plan.initial_input["message"]["content"]
                .as_str()
                .unwrap()
                .to_owned(),
            NativeActorPlan::Codex(plan) => {
                plan.turn["input"][0]["text"].as_str().unwrap().to_owned()
            }
            _ => panic!("unexpected adapter"),
        };
        assert!(words.ends_with(prompt));
        (plans, words, plan)
    }
    /// The turn completes: its receipt and answer enter the chat.
    fn complete(&mut self, plans: &NativePlans, answer: &str) {
        let identity = if self.model.facts.choice.driver_id == CLAUDE_CLI {
            NativeIdentity::Claude {
                session_id: CLAUDE.into(),
            }
        } else {
            NativeIdentity::Codex {
                thread_id: CODEX.into(),
                turn_id: self.request.run_id.clone(),
            }
        };
        let result = ActorResult {
            identity: Some(identity),
            answer: answer.into(),
            outcome: ActorOutcome::Completed,
            usage: None,
            context: None,
        };
        plans
            .observe_result(&self.ctx, &self.scope, &self.request, &self.model, &result)
            .unwrap();
        let delivery = plans
            .take_handoff_delivery(&self.request.run_id)
            .unwrap_or(Value::Null);
        self.log
            .record(&self.model.facts.choice, &self.request, answer, delivery);
        let events = self.log.runs.get_mut(&self.request.run_id).unwrap();
        // The session the harness reported, as a real run files it.
        if self.model.facts.choice.driver_id == CLAUDE_CLI {
            events[2]["payload"]["output"]["sessionId"] = json!(CLAUDE);
        } else {
            events[2]["payload"]["output"]["codex"] = json!({"threadId":CODEX});
        }
    }
    fn turn(&mut self, driver: &str, resume: bool, prompt: &str, answer: &str) -> String {
        let (plans, words) = self.ask(driver, resume, prompt);
        self.complete(&plans, answer);
        words
    }
    /// The turn is cut short after a partial answer. `code` is what a Stop, a
    /// usage limit or a closed app leaves on the external call.
    fn cut(&mut self, driver: &str, resume: bool, prompt: &str, partial: &str, code: &str) {
        let (_plans, _) = self.ask(driver, resume, prompt);
        self.log.record(
            &self.model.facts.choice,
            &self.request,
            partial,
            Value::Null,
        );
        let events = self.log.runs.get_mut(&self.request.run_id).unwrap();
        events[2]["kind"] = json!("tool.failed");
        events[2]["payload"] = json!({"toolCallId":"tool","capabilityId":"external_agent.run",
            "providerId":"external-agent","error":{"code":code,"message":code}});
        events[3]["kind"] = json!("run.failed");
        events[3]["payload"] = json!({"error":{"code":code,"message":code}});
    }
}

fn count(words: &str, fact: &str) -> usize {
    words.matches(fact).count()
}

#[test]
fn a_turn_cut_short_reaches_the_next_model_once() {
    for code in [
        "run_cancelled",
        "provider_usage_limit",
        "external_agent_interrupted_by_runtime_restart",
    ] {
        let mut chat = Chat::new();
        chat.turn(CLAUDE_CLI, false, "Plan the import", "Plan ready.");
        chat.cut(
            CLAUDE_CLI,
            true,
            "Use only EUR-77 from now on",
            "Started the parser.",
            code,
        );
        let first = chat.turn("codex", false, "Continue", "Noted.");
        for fact in [
            "Plan the import",
            "Plan ready.",
            "Use only EUR-77 from now on",
            "Started the parser.",
        ] {
            assert_eq!(count(&first, fact), 1, "{code}: {fact}");
        }
        // The same thread again, as after a reopen: nothing is repeated.
        let second = chat.turn("codex", true, "Go on", "Done.");
        assert_eq!(second, "Go on", "{code}");
        // Back in the session that ran the cut turn: its own words stay out.
        let back = chat.turn(CLAUDE_CLI, true, "Check it", "Checked.");
        assert_eq!(count(&back, "EUR-77"), 0, "{code}");
        assert_eq!(count(&back, "Noted."), 1, "{code}");
    }
}

#[test]
fn a_cut_first_turn_reaches_a_fresh_session_of_the_same_model() {
    let mut chat = Chat::new();
    chat.cut(
        CLAUDE_CLI,
        false,
        "Use only EUR-77",
        "Started the parser.",
        "run_cancelled",
    );
    let next = chat.turn(CLAUDE_CLI, false, "Continue", "Noted.");
    assert_eq!(count(&next, "Use only EUR-77"), 1);
    assert_eq!(chat.turn(CLAUDE_CLI, true, "Go on", "Done."), "Go on");
}

#[test]
fn the_same_request_retried_on_another_model_is_written_once() {
    let mut chat = Chat::new();
    chat.cut(
        CLAUDE_CLI,
        false,
        "Use only EUR-77",
        "Started the parser.",
        "provider_usage_limit",
    );
    let retry = chat.turn("codex", false, "Use only EUR-77", "Done.");
    assert_eq!(count(&retry, "Use only EUR-77"), 1);
    assert_eq!(count(&retry, "Started the parser."), 1);
    assert_eq!(chat.turn("codex", true, "Go on", "Done."), "Go on");
}

#[test]
fn a_message_that_waited_in_the_queue_reaches_the_other_model() {
    let mut chat = Chat::new();
    chat.turn(CLAUDE_CLI, false, "Plan the import", "Plan ready.");
    chat.turn("codex", false, "Check the plan", "Checked.");
    // Typed for Claude while Claude's first turn ran, dispatched after Codex.
    chat.turn(
        CLAUDE_CLI,
        true,
        "Use only EUR-77 from now on",
        "Understood.",
    );
    chat.log.runs.get_mut("r-2").unwrap()[0]["payload"]["workspace"]["queueRequest"] = json!({
        "displayPrompt":"Use only EUR-77 from now on",
        "submittedAt":"2026-12-10T01:00:02.500Z"
    });
    let next = chat.turn("codex", true, "Continue", "Noted.");
    assert_eq!(count(&next, "Understood."), 1);
    assert_eq!(count(&next, "Use only EUR-77 from now on"), 1);
    assert_eq!(chat.turn("codex", true, "Go on", "Done."), "Go on");
}

#[test]
fn a_message_that_opens_with_a_file_path_is_not_a_command() {
    const PATH: &str = "/etc/nginx/nginx.conf fails on line 7";
    let mut chat = Chat::new();
    chat.turn(CLAUDE_CLI, false, "Use only EUR-77", "Understood.");
    let first = chat.turn("codex", false, PATH, "Line 7 lacks a semicolon.");
    assert_eq!(count(&first, "Use only EUR-77"), 1);
    let back = chat.turn(CLAUDE_CLI, true, "Continue", "Noted.");
    assert_eq!(count(&back, PATH), 1);
    assert_eq!(count(&back, "Line 7 lacks a semicolon."), 1);
    assert_eq!(chat.turn(CLAUDE_CLI, true, "Go on", "Done."), "Go on");
    // A real command still goes out bare, for the harness to run.
    chat.turn("codex", true, "Look again", "Still line 7.");
    assert_eq!(chat.ask(CLAUDE_CLI, true, "/compact").1, "/compact");
}

#[test]
fn an_imported_chat_is_known_to_the_agent_that_continues_it() {
    for (user, assistant) in [
        ("imported-aa11", "imported-bb22"),
        (
            "conversation-transfer:00000000",
            "conversation-transfer:00000001",
        ),
    ] {
        let mut chat = Chat::new();
        for (n, id, role, body) in [
            (0, user, "user", "Use only EUR-77"),
            (1, assistant, "assistant", "Understood."),
        ] {
            chat.log
                .rows
                .push(json!({"id":id,"conversationId":"conversation","role":role,
                "title":"","body":body,"createdAt":format!("2026-12-09T01:00:0{n}.000Z")}));
        }
        // Any other row without a run stays out, as before.
        chat.log.rows.push(
            json!({"id":"note-1","conversationId":"conversation","role":"assistant",
            "title":"","body":"unsigned row","createdAt":"2026-12-09T01:00:03.000Z"}),
        );
        let first = chat.turn("codex", false, "Continue", "Noted.");
        assert_eq!(count(&first, "Use only EUR-77"), 1, "{user}");
        assert_eq!(count(&first, "Understood."), 1);
        assert_eq!(count(&first, "unsigned row"), 0);
        assert_eq!(chat.turn("codex", true, "Go on", "Done."), "Go on");
        let other = chat.turn(CLAUDE_CLI, false, "Review", "Fine.");
        assert_eq!(count(&other, "Use only EUR-77"), 1);
    }
}
