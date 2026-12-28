//! A native permission request must reach the same actionable card as other
//! external_agent.run approvals, even with a full project launch.
#![allow(dead_code)]
include!("support/run_runtime.rs");

use std::{sync::mpsc, time::Duration};

struct TestPlans(Owners);
impl ActorPlanOwner for TestPlans {
    fn observe_result(&self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest, _: &dyn ModelReservation, _: &ActorResult) -> AgentResult<()> {
        Ok(())
    }

    fn prepare(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, req: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        assert_eq!(req.input["nativePermission"]["value"], "full", "the host owns the project level");
        assert_eq!(req.policy_context["missionFullAccess"], true);
        if model.facts().choice.harness_id != "pi" {
            return self.0.prepare(ctx, scope, model, req);
        }
        let root = self.0.root.clone();
        let admitted = codevalanche_agent_runtime::pi::admission::Admitted {
            run_id: req.run_id.clone(), connection_id: "fixture".into(), revision: 1,
            user_data: root.clone(), home: root.clone(), command: root.join("fixture"),
            args: vec!["--mode".into(), "rpc".into(), "--no-approve".into()],
            held: vec![], environment: Default::default(), cwd: root.clone(),
            native_provider_id: "fixture".into(), model_id: None, secrets: vec![],
            session: codevalanche_agent_runtime::acp_connections::admission::SessionScope {
                workspace_id: scope.workspace_id.clone(), conversation_id: scope.conversation_id.clone(),
                workspace_root: root.clone(), connection_id: "fixture".into(),
                actor_kind: "local_user".into(), actor_id: scope.actor_id.clone(), account_id: None,
            },
            stored_session: None, session_binding: "a".repeat(64), session_home: root.join("sessions"),
        };
        Ok(NativeActorPlan::Pi(pi::PiRun {
            helper: root.join("helper"), admitted, prompt: "Work".into(),
            run_id: req.run_id.clone(), request_timeout: Duration::from_secs(10), reactions: None,
        }))
    }
}

struct AskingAgent(mpsc::Sender<Value>);
impl ActorFactory for AskingAgent {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let request = match plan {
            NativeActorPlan::Acp(_) => json!({"type":"permission_request","id":7,"params":{
                "sessionId":"fixture","toolCall":{"kind":"fetch","title":"Read docs","rawInput":{"url":"https://example.test/"}},
                "options":[{"optionId":"yes","kind":"allow_once"},{"optionId":"no","kind":"reject_once"}]}}),
            NativeActorPlan::Pi(_) => json!({"kind":"native_request","id":7,"method":"confirm/dialog","params":{},
                "card":{"scope":"plugin.execute","nativeRequest":{"harnessId":"pi","method":"confirm/dialog","title":"Read docs?"}}}),
            _ => panic!("unexpected plan"),
        };
        let report = self.0.clone();
        let (handle, inbox) = controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.turn_input_written();
            resources.sink.commit(request).unwrap();
            report.send(json!("asked")).unwrap();
            if let Ok(envelope) = inbox.commands.recv_timeout(Duration::from_secs(15)) {
                if let ControlCommand::Respond { id, result, .. } = envelope.command {
                    let _ = envelope.reply.send(ControlReply::Accepted);
                    let _ = report.send(json!([id, result["decision"]]));
                }
            }
            let _ = done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None });
        });
        Ok(RunningActor { handle, completion })
    }
}

fn relay(harness: &str) {
    let (tx, rx) = mpsc::channel();
    let (temp, mut runtime, mut ctx, _, log) = execution_fixture(Arc::new(AskingAgent(tx)), false);
    ctx.request_id = format!("request_card_{harness}");
    let root = temp.path();
    Arc::get_mut(&mut runtime).unwrap().services.plans = Arc::new(TestPlans(Owners { log, root: root.into() }));
    let run = runtime.admit(&ctx, &json!({"action":"start_run","serverRunId":format!("run_missions_{harness}"),
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",root.display()),"conversationId":"conversation_project"},
        "acceptedPrompt":"Work"})).unwrap().run_id;
    runtime.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Work","modelChoice":{"connectionId":"fixture","driverId":harness,"modelId":"model","harnessId":harness}}})).unwrap();
    runtime.execute(&ctx, &run).unwrap();
    assert_eq!(rx.recv_timeout(Duration::from_secs(15)).unwrap(), "asked");
    let events = runtime.store.read_run(&run).unwrap();
    let card = &events.iter().find(|e| e["kind"] == "approval.requested").expect("no automatic reply")["payload"];
    assert_eq!(card["nativeRequest"]["harnessId"], harness);
    assert_eq!(card["scope"], "remote.execute", "native request must use a supported external-agent scope");
    assert!(card["nativeRequest"]["commandPreview"].as_str().is_some_and(|s| !s.is_empty()));
    let state = runtime.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!(state["pendingApprovalIds"], json!([card["approvalId"]]));
    runtime.api_action(&ctx, &run, &json!({"action":"grant_approval","approvalId":card["approvalId"],
        "scope":card["scope"],"grant":"allow_once"})).unwrap();
    assert_eq!(rx.recv_timeout(Duration::from_secs(15)).unwrap(), json!([7,"allow_once"]));
}

#[test]
fn acp_fetch_reaches_the_card_and_gets_the_answer() { relay("acp"); }

#[test]
fn pi_confirm_reaches_the_card_and_gets_the_answer() { relay("pi"); }
