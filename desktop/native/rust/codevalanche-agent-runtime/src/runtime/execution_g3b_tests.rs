use super::*;
use crate::ports::{BoundUsage, LaunchMaterial, ModelFacts, ModelReservation};
struct Model {
    facts: ModelFacts,
    private: Vec<String>,
}
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        panic!("no process expected")
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn private_environment_values(&self) -> &[String] {
        &self.private
    }
}
fn sink() -> RunSink {
    let root = std::env::temp_dir();
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.clone(),
            profile_dir: root.clone(),
            home_dir: root.clone(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            now: "2026-11-15T11:00:00Z".into(),
            authorization: None,
        },
        request_id: "fixture".into(),
        now: "2026-11-15T11:00:00Z".into(),
    };
    let model = Model {
        facts: ModelFacts {
            choice: ModelChoice {
                connection_id: "c".into(),
                driver_id: "fixture".into(),
                model_id: "fixture".into(),
                harness_id: "fixture".into(),
            },
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: Value::Null,
            connection: Value::Null,
            credential_generation: "fixture".into(),
        },
        private: vec!["failure_message".into(), "synthetic-private-value".into()],
    };
    RunSink {
        runtime: Weak::new(),
        ctx,
        scope: RunScope {
            tenant_id: "t".into(),
            actor_id: "o".into(),
            workspace_id: "w".into(),
            workspace_root: root.clone(),
            conversation_id: "c".into(),
        },
        project: ProjectFolders::new(&root, []),
        actor_cwd: root,
        run_id: "r".into(),
        incident_id: None,
        send_claim: None,
        tool: json!({}),
        harness: "fixture".into(),
        protocol: "fixture".into(),
        public_text: Mutex::new(std::collections::BTreeMap::new()),
        public_plain: Mutex::new(std::collections::BTreeMap::new()),
        public_data: Mutex::new(
            codevalanche_agent_process::known_text::KnownDataStream::new(model.private.clone()),
        ),
        answer: Mutex::new(String::new()),
        terminal: std::sync::atomic::AtomicBool::new(false),
        completed_turn: Mutex::new(None),
        private_result: Mutex::new(None),
        quota_observation: Mutex::new(None),
        codex_quota_observation: Mutex::new(None),
        claude_report: Mutex::new(None),
        failure_message: Mutex::new(None),
        failure_detail: Mutex::new(None),
        interruption: Mutex::new(None),
        model: std::sync::Arc::new(model),
        request: NativeToolRequest {
            run_id: "r".into(),
            tool_call_id: "t".into(),
            capability_id: "fixture".into(),
            provider_id: "fixture".into(),
            input: json!({}),
            operation: json!({}),
            policy_context: json!({}),
            user_question_resume: None,
            effective_effort: None,
            quota_replay: None,
            accepted_material: None,
        },
        fork: Mutex::new(None),
    }
}
#[test]
fn n10_g3b_private_value_does_not_rewrite_the_event_discriminator() {
    let sink = sink();
    let result = sink.commit(json!({"kind":"failure_message","message":"synthetic-private-value"}));
    assert!(
        result.is_ok(),
        "valid environment values must not alter event routing: {result:?}"
    );
    assert_eq!(
        sink.failure_message.lock().unwrap().as_deref(),
        Some("[REDACTED]")
    );
}

#[test]
fn n10_g3b_public_native_text_and_plain_chunks_mask_split_values() {
    let sink = sink();
    let mut shown = String::new();
    for piece in ["synthetic-private-", "value"] {
        shown.push_str(&sink.project_public_output(piece, "stderr").unwrap());
    }
    assert_eq!(shown, "[REDACTED]");
    let mut text = String::new();
    for piece in ["synthetic-private-", "value"] {
        let projected = sink.project_public_output(&format!("{}\n",json!({"format":"codevalanche.assistant_delta.v1","itemId":"failure_message","text":piece,"done":false})),"stdout").unwrap();
        let frame: Value = serde_json::from_str(&projected).unwrap();
        assert_eq!(frame["itemId"], "failure_message");
        text.push_str(frame["text"].as_str().unwrap());
    }
    assert_eq!(text, "[REDACTED]");
}

/// Sol W14 follow-up A1: a Codex `item/tool/call` is recorded with the
/// project's private values hidden, as one complete snapshot; the request
/// that runs keeps them, and the protocol's own words are untouched.
#[test]
fn n10_g3b_a1_a_native_tool_request_is_published_without_private_values() {
    let sink = sink();
    let event = json!({"method":"item/tool/call","id":7,"params":{"tool":"stdout","arguments":{"note":"synthetic-private-value","status":"failure_message"}}});
    let original = event.clone();
    let evidence = sink.native_tool_request_evidence(&event);
    let content = evidence["content"].as_str().unwrap();
    assert!(!content.contains("synthetic-private-value"), "{content}");
    let shown: Value = serde_json::from_str(content).unwrap();
    assert_eq!((shown["method"].as_str(), shown["id"].as_i64(), shown["params"]["tool"].as_str()), (Some("item/tool/call"), Some(7), Some("stdout")));
    assert_eq!(shown["params"]["arguments"]["note"], "[REDACTED]");
    assert_eq!(event, original, "what runs keeps the original values");
    // A complete snapshot: nothing held back for a later record.
    let again = sink.native_tool_request_evidence(&json!({"method":"item/tool/call","id":8,"params":{"note":"synthetic-"}}));
    assert!(again["content"].as_str().unwrap().contains("synthetic-"), "{again}");
}

/// Sol W14 follow-up A2: a Claude child that fails with a private value in
/// its stderr is filed as before, and its published message hides the value.
#[test]
fn n10_g3b_a2_a_claude_failure_message_hides_private_values() {
    use super::super::claude_failure::{file_settled_child_labelled, filing_route, ChildReport};
    let private = vec!["synthetic-private-value".to_owned(), "abcd".to_owned()];
    let (route, label) = filing_route("anthropic-cli").expect("claude route");
    // The CLI's own words on its failure (collector), with its stderr tail.
    let report = |words: &str| ChildReport { exit_code: 1, collector_failure: Some(words.into()), failure_in_cli_words: true, stderr_tail: words.into(), ..Default::default() };
    let with = file_settled_child_labelled(&report("Error: refused synthetic-private-value here"), route, label, None, true);
    let without = file_settled_child_labelled(&report("Error: refused [REDACTED] here"), route, label, None, true);
    assert_eq!(with.code, without.code, "the filing does not depend on masking");
    let shown = public_failure_message(Some(with.message.clone()), &private).unwrap();
    assert!(with.message.contains("synthetic-private-value"), "fixture: the raw message carries it: {}", with.message);
    assert!(!shown.contains("synthetic-private-value"), "{shown}");
    // Legitimate text that is only a prefix of a private value stays whole.
    assert_eq!(public_failure_message(Some("problem ab".into()), &private).as_deref(), Some("problem ab"));
    assert_eq!(public_failure_message(None, &private), None);
}

fn sink_with(private: &[&str]) -> RunSink {
    let mut sink = sink();
    let known: Vec<String> = private.iter().map(|s| s.to_string()).collect();
    *sink.public_data.get_mut().unwrap() = codevalanche_agent_process::known_text::KnownDataStream::new(known.clone());
    let model = Model { facts: sink.model.facts().clone(), private: known };
    sink.model = std::sync::Arc::new(model);
    sink
}

/// Sol W14 follow-up A3: legitimate text is never lost or joined. A plain
/// chunk ending in the start of a value gives it back at the end; two
/// independent records are masked each on its own; two deltas of one item
/// still hide a value split between them.
#[test]
fn n10_g3b_a3_text_is_given_back_at_the_end_and_records_are_masked_alone() {
    let sink = sink_with(&["abcd"]);
    let mut out = sink.project_public_output("problem ab", "stdout").unwrap();
    for (channel, tail) in sink.take_public_tails().unwrap() {
        assert_eq!(channel, "stdout");
        out.push_str(&tail);
    }
    assert_eq!(out, "problem ab", "each legitimate piece once, in its channel");
    assert!(sink.take_public_tails().unwrap().is_empty(), "the buffers are empty after the end");
    // Two independent complete records: never joined into a value.
    let first = sink.project_public_output(&format!("{}\n", json!({"type":"note","text":"ab"})), "stdout").unwrap();
    let second = sink.project_public_output(&format!("{}\n", json!({"type":"note","text":"cd"})), "stdout").unwrap();
    let text = |line: &str| serde_json::from_str::<Value>(line.trim()).unwrap()["text"].as_str().unwrap().to_owned();
    assert_eq!((text(&first), text(&second)), ("ab".to_owned(), "cd".to_owned()));
    let whole = sink.project_public_output(&format!("{}\n", json!({"type":"note","text":"x abcd y"})), "stdout").unwrap();
    assert_eq!(text(&whole), "x [REDACTED] y");
    // Two deltas of the same item: still hidden.
    let mut joined = String::new();
    for (piece, done) in [("ab", false), ("cd", true)] {
        let line = sink.project_public_output(&format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","itemId":"i1","text":piece,"done":done})), "stdout").unwrap();
        joined.push_str(&text(&line));
    }
    assert_eq!(joined, "[REDACTED]");
}

/// RV4 note on G3b-1340: a native question is journaled like a native tool
/// request: the project's private values hidden, one complete snapshot,
/// and the ids the answer needs untouched.
#[test]
fn n10_g3b_rv4_a_native_question_is_journaled_without_private_values() {
    let private = vec!["synthetic-private-value".to_owned()];
    let request = json!({"requestId":"req_1","questions":[{"id":"question_1","prompt":"Use synthetic-private-value?","multiSelect":false,"allowOther":true,"options":[{"id":"option_1","label":"yes"}]}]});
    let shown = public_question(&request, &private);
    assert!(!shown.to_string().contains("synthetic-private-value"), "{shown}");
    assert_eq!(shown["questions"][0]["prompt"], "Use [REDACTED]?");
    assert_eq!((shown["requestId"].as_str(), shown["questions"][0]["id"].as_str(), shown["questions"][0]["options"][0]["id"].as_str()), (Some("req_1"), Some("question_1"), Some("option_1")));
    assert_eq!(public_question(&request, &[]), request, "nothing private, nothing changes");
}

#[test]
fn public_evidence_masks_the_record_but_only_durable_completion_publishes_the_original_turn() {
    let mut sink = sink();
    sink.protocol = "codex".into();
    sink.tool = json!({"providerId":"p","toolCallId":"c","capabilityId":"a"});
    let turn = json!({"id":"t","text":"synthetic-private-value"});
    let frame = json!({"schema":"codevalanche.harness_semantic_event.v1","raw":{"type":"turn/completed","turn":turn}});
    let event = json!({"kind":"evidence","entry":{"kind":"stream_json","content":frame.to_string()}});
    let (entry, pending) = sink.prepare_evidence(event.clone()).unwrap();
    assert_eq!(entry["toolCallId"], "c");
    assert!(!entry.to_string().contains("synthetic-private-value"));
    assert_eq!(pending.as_ref(), Some(&turn));
    assert!(sink.completed_turn.lock().unwrap().is_none());
    sink.observe_stream_commit(&json!({"kind":"evidence.added"}),pending).unwrap();
    assert_eq!(sink.completed_turn.lock().unwrap().as_ref(),Some(&turn));
    sink.protocol="claude".into();
    let (other, pending) = sink.prepare_evidence(event).unwrap();
    assert!(pending.is_none());
    assert_eq!(other,entry);
}

#[test]
fn evidence_keeps_large_unmodified_fields_in_place() {
    let sink = sink();
    let mut value = json!({"entry":{"kind":"note","content":"synthetic-private-value"}});
    value["entry"]["details"] = Value::String("x".repeat(131071));
    let initial = value["entry"]["details"].as_str().unwrap().as_ptr();
    let (entry, pending) = sink.prepare_evidence(value).unwrap();
    assert!(pending.is_none());
    assert_eq!(entry["details"].as_str().unwrap().as_ptr(),initial);
    assert!(!entry.to_string().contains("synthetic-private-value"));
}

#[test]
fn actor_built_cards_keep_the_scope_studio_shows() {
    let mut sink = sink();
    for (protocol, asked, scope) in [
        ("pi", "plugin.execute", "remote.execute"), ("muse", "plugin.execute", "remote.execute"), ("opencode", "plugin.execute", "remote.execute"),
        ("pi", "network", "remote.execute"), ("muse", "network", "remote.execute"), ("opencode", "network", "remote.execute"),
        ("pi", "fs.write", "fs.write"), ("muse", "fs.write", "fs.write"), ("opencode", "fs.write", "fs.write"), ("zcode", "fs.write", "fs.write"),
        ("pi", "terminal.exec", "terminal.exec"), ("muse", "terminal.exec", "terminal.exec"), ("opencode", "terminal.exec", "terminal.exec"), ("zcode", "terminal.exec", "terminal.exec"),
    ] {
        sink.protocol = protocol.into();
        let request = json!({"harnessId":protocol,"title":"Ask","commandPreview":"input"});
        let (shown, card) = sink.approval_card(&json!({"card":{"scope":asked,"nativeRequest":request}}));
        assert_eq!(shown, scope, "{protocol} {asked}");
        let mut expected = request;
        if protocol == "pi" { expected["commandPreview"] = json!("Ask\ninput"); }
        assert_eq!(card, expected, "{protocol} {asked}");
    }
}
