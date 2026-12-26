//! An approval card names what "Allow" lets the agent do: the tool and its
//! input for a tool that is not a command, and the folder a command runs in.
#![allow(dead_code)]
include!("support/run_runtime.rs");

use std::{sync::mpsc, time::Duration};

struct Plans(Owners, &'static str);
impl ActorPlanOwner for Plans {
    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
    fn prepare(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        req: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        if self.1 == "acp" {
            return self.0.prepare(ctx, scope, model, req);
        }
        Ok(NativeActorPlan::Claude(claude::ClaudeRun {
            helper: self.0.root.join("helper"),
            launch_options: json!({}),
            collector_options: json!({}),
            initial_input: json!({}),
            accepts_effort: false,
            mcp: None,
            parked: None,
            plugin: None,
        }))
    }
}

struct CliModel(ModelFacts, std::path::PathBuf);
impl ModelReservation for CliModel {
    fn facts(&self) -> &ModelFacts {
        &self.0
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: self.1.join("fixture-cli"),
            args: args.to_vec(),
            cwd: self.1.clone(),
            environment: Default::default(),
        })
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct CliAi(std::path::PathBuf);
impl NativeAiPort for CliAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        let facts = ModelFacts {
            choice: request.choice.clone(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: Value::Null,
            connection: Value::Null,
            credential_generation: "fixture".into(),
        };
        Ok(ModelAdmission::Ready(Arc::new(CliModel(
            facts,
            self.0.clone(),
        ))))
    }
}

struct Asks(Value, mpsc::Sender<()>);
impl ActorFactory for Asks {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (request, asked) = (self.0.clone(), self.1.clone());
        let (handle, inbox) = controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.turn_input_written();
            resources.sink.commit(request).unwrap();
            asked.send(()).unwrap();
            while !inbox.stop_requested() {
                std::thread::park_timeout(Duration::from_millis(5));
            }
            let _ = done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            });
        });
        Ok(RunningActor { handle, completion })
    }
}

/// The native request of the card `harness` puts up for `request`, and the project's folder.
fn card(harness: &'static str, request: Value) -> (Value, String) {
    let (tx, rx) = mpsc::channel();
    let (temp, mut runtime, mut ctx, _, log) =
        execution_fixture(Arc::new(Asks(request, tx)), false);
    ctx.request_id = "request_card".into();
    let root = temp.path();
    let services = &mut Arc::get_mut(&mut runtime).unwrap().services;
    services.plans = Arc::new(Plans(
        Owners {
            log,
            root: root.into(),
        },
        harness,
    ));
    services.ai = Arc::new(CliAi(root.into()));
    let run = runtime.admit(&ctx, &json!({"action":"start_run","serverRunId":"run_card",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",root.display()),"conversationId":"conversation_card"},
        "acceptedPrompt":"Work"})).unwrap().run_id;
    runtime.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Work","modelChoice":{"connectionId":"fixture","driverId":harness,"modelId":"model","harnessId":harness}}})).unwrap();
    runtime.execute(&ctx, &run).unwrap();
    rx.recv_timeout(Duration::from_secs(15)).unwrap();
    let events = runtime.store.read_run(&run).unwrap();
    let card = events
        .iter()
        .find(|e| e["kind"] == "approval.requested")
        .expect("a card")["payload"]["nativeRequest"]
        .clone();
    runtime.cancel(&ctx, &run, "user").ok();
    runtime.revoke(&run).ok();
    (card, root.display().to_string())
}
fn claude(tool: &str, input: Value) -> Value {
    card("claude-code", json!({"kind":"native_request","id":"r1","method":"can_use_tool","params":{"tool_name":tool,"tool_use_id":"t1","input":input}})).0
}
fn acp(raw: Value) -> (Value, String) {
    card(
        "acp",
        json!({"type":"permission_request","id":7,"params":{"sessionId":"s","toolCall":{"kind":"execute","title":"Run","rawInput":raw},
        "options":[{"optionId":"yes","kind":"allow_once"},{"optionId":"no","kind":"reject_once"}]}}),
    )
}

#[test]
fn a_claude_tool_that_is_not_a_command_shows_its_name_and_input() {
    let shown = |tool: &str, input: Value| {
        claude(tool, input)["commandPreview"]
            .as_str()
            .unwrap_or("")
            .to_owned()
    };
    let mcp = shown(
        "mcp__database__run_query",
        json!({"query":"DROP TABLE users"}),
    );
    assert!(
        mcp.contains("mcp__database__run_query") && mcp.contains("DROP TABLE users"),
        "{mcp:?}"
    );
    let remote = shown(
        "mcp__servers__run",
        json!({"command":"uptime","host":"production"}),
    );
    assert!(
        remote.contains("mcp__servers__run") && remote.contains("uptime") && remote.contains("production"),
        "{remote:?}"
    );
    let fetch = shown(
        "WebFetch",
        json!({"url":"https://example.test/x","prompt":"Read"}),
    );
    assert!(
        fetch.contains("WebFetch") && fetch.contains("https://example.test/x"),
        "{fetch:?}"
    );
    assert_eq!(
        shown(
            "NotebookEdit",
            json!({"notebook_path":"/ws/a.ipynb","new_source":"x"})
        ),
        "/ws/a.ipynb"
    );
    assert!(
        shown("mcp__notes__write", json!({"text":"x".repeat(5000)})).ends_with('…'),
        "a cut input says so"
    );
}

#[test]
fn a_claude_command_and_file_keep_their_own_preview() {
    assert_eq!(
        claude("Bash", json!({"command":"npm test","description":"Tests"}))["commandPreview"],
        "npm test"
    );
    assert_eq!(
        claude("Write", json!({"file_path":"/ws/a.ts","content":"x"}))["commandPreview"],
        "/ws/a.ts"
    );
}

#[test]
fn an_acp_command_card_names_the_folder_the_command_runs_in() {
    let elsewhere = std::env::temp_dir().join("elsewhere").display().to_string();
    let (named, _) = acp(json!({"CommandLine":"rm -rf data","Cwd":elsewhere}));
    assert_eq!(named["commandPreview"], "rm -rf data");
    assert_eq!(named["cwd"], elsewhere.as_str());
    let (inside, root) = acp(json!({"command":"npm test","cwd":"app"}));
    assert_eq!(
        inside["cwd"],
        std::path::Path::new(&root)
            .join("app")
            .display()
            .to_string()
    );
    let (silent, root) = acp(json!({"command":"npm test"}));
    assert_eq!(silent["cwd"], root.as_str());
}
