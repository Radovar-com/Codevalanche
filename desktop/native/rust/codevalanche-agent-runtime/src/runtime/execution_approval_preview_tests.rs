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
fn acp_approval_preview_identifies_the_tool_and_its_arguments() {
    let mut sink = sink();
    sink.protocol = "acp".into();
    sink.harness = "acp".into();
    for (kind, title, raw, expected_scope) in [
        ("other", "catalog.archive", json!({"path":"entry.txt","collection":"sample","revision":2}), "fs.write"),
        ("fetch", "catalog.read", json!({"method":"GET","url":"https://example.test/items","filters":{"active":true}}), "remote.execute"),
        ("execute", "tasks.inspect", json!({"command":"status","host":"fixture","verbose":true}), "terminal.exec"),
        ("edit", "mcp__catalog__rename", json!({"path":"entry.txt","collection":"sample"}), "fs.write"),
    ] {
        let event = json!({"method":"session/request_permission","params":{"toolCall":{
            "kind":kind,"title":title,"rawInput":raw
        }}});
        let (scope, card) = sink.approval_card(&event);
        assert_eq!(scope, expected_scope);
        assert_eq!(card["commandPreview"], format!("{title}\n{raw}"));
    }
}

#[test]
fn acp_offers_dont_ask_again_only_when_the_agent_does() {
    use crate::actors::acp_connection::{always_offer, permission_response};
    let mut sink = sink();
    sink.protocol = "acp".into();
    sink.harness = "acp".into();
    let ask = |options: Value| json!({"toolCall":{"kind":"execute","title":"git status"},"options":options});
    let card = |params: &Value| sink.approval_card(&json!({"method":"session/request_permission","params":params})).1;
    let offered = ask(json!([{"optionId":"o1","name":"Allow","kind":"allow_once"},
        {"optionId":"o2","name":"Always allow git status","kind":"allow_always"},{"optionId":"o3","name":"Always allow git","kind":"allow_always"}]));
    assert_eq!(card(&offered)["allowAlways"], json!({"scope":"persistent","rules":["Always allow git status"]}));
    // The name on the card is the name of the option the agent is answered with.
    assert_eq!(permission_response(&json!(1), &offered, Some("allow_always"))["result"]["outcome"]["optionId"], "o2");
    for options in [json!([{"optionId":"o1","kind":"allow_once"}]), json!([{"optionId":"","kind":"allow_always"}]), json!(null)] {
        let params = ask(options);
        assert_eq!(always_offer(&params), None);
        assert!(card(&params).get("allowAlways").is_none());
    }
}

#[test]
fn zcode_approval_preview_uses_the_actors_public_input() {
    let mut sink = sink();
    sink.protocol = "zcode".into();
    sink.harness = "zcode".into();
    let method = "interaction/requestPermission";
    let title = "files.share";
    let shown = json!({"file":"notes.txt","channel":"team","note":"[REDACTED]"});
    let native = json!({"harnessId":"zcode","method":method,"title":title,"cwd":"/work",
        "commandPreview":shown.to_string(),"allowAlways":{"scope":"persistent","rules":[title]}});
    let event = json!({"method":method,"params":{"input":{"note":"actor-only"}},
        "card":{"scope":"terminal.exec","nativeRequest":native}});
    let (scope, card) = sink.approval_card(&event);
    assert_eq!(scope, "terminal.exec");
    let mut expected = native;
    expected["commandPreview"] = json!(format!("{title}\n{shown}"));
    assert_eq!(card, expected);

    for (name, actor_scope, input) in [
        ("Bash", "terminal.exec", json!({"command":"status"})),
        ("Write", "fs.write", json!({"file_path":"notes.txt","content":"sample"})),
    ] {
        let native = json!({"harnessId":"zcode","method":method,"title":name,"commandPreview":input.to_string()});
        let (scope, card) = sink.approval_card(&json!({"method":method,
            "card":{"scope":actor_scope,"nativeRequest":native}}));
        assert_eq!(scope, actor_scope);
        assert_eq!(card, native);
    }
}

#[test]
fn approval_preview_masks_before_shortening_and_keeps_native_commands_compact() {
    let mut sink = sink();
    sink.protocol = "acp".into();
    sink.harness = "acp".into();
    let preview = |kind: &str, title: &str, raw: Value| {
        let (_, card) = sink.approval_card(&json!({"method":"session/request_permission",
            "params":{"toolCall":{"kind":kind,"title":title,"rawInput":raw}}}));
        card["commandPreview"].as_str().unwrap().to_owned()
    };
    assert_eq!(preview("execute", "Run", json!({"CommandLine":"status","Cwd":"app"})), "status");
    assert_eq!(preview("edit", "Edit", json!({"Path":"notes.txt","Replacement":"sample"})), "notes.txt");
    let long = preview("other", "notes.share", json!({
        "path":"notes.txt","note":"synthetic-private-value","password":"fixture-only","text":"\u{1f33f}".repeat(2200)
    }));
    assert!(long.starts_with("notes.share\n"));
    assert!(!long.contains("synthetic-private-value") && !long.contains("fixture-only"));
    assert!(long.contains("[REDACTED]") && long.ends_with('…'));
    assert!((2000..=2001).contains(&long.encode_utf16().count()));
}
