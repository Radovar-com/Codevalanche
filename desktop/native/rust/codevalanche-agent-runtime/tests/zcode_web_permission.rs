//! A ZCode web request, from the real ZCode actor and a scripted app-server to
//! the two places that pick the card to show: the engine's running list and
//! Studio's own projection (run by Node over this run's journal), and back to
//! ZCode with the person's answer. Needs FN3_TEST_ROOT, FN3_AGENT_HELPER,
//! FN3_ACTOR_FIXTURE (`fn3_zcode_probe` beside it) and FN3_TEST_NODE.
#![allow(dead_code)]
include!("support/run_runtime.rs");
#[path = "support/actors.rs"]
mod native;

use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    workspace::BodyState,
    zcode::{
        admission::{admit, expected_connection_id, Request},
        install::Installation,
    },
};
use std::{collections::BTreeMap, path::{Path, PathBuf}};

const REQUEST: &str = "web-1";

/// ZCode's own answers for one request, as its options carry them.
fn options() -> Value {
    json!([
        {"kind":"allow_once","optionId":"allow_once","name":"Allow once","response":{"decision":"allow","reason":"Approved once"}},
        {"kind":"allow_always","optionId":"allow_project","name":"Always allow in this project","response":{"decision":"allow","permissionUpdates":[{"type":"addRules","behavior":"allow","rules":[{"toolName":"WebFetch"}]}]}},
        {"kind":"deny","optionId":"deny","name":"Deny","response":{"decision":"deny","reason":"rejected by the user"}}
    ])
}
/// The frozen `permission_deny` conversation with this tool in its request.
fn script(run: &str, tool: &str, input: &Value) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/zcode-node.json");
    let oracle: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut script = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "permission_deny").unwrap()["script"].clone();
    let request = script["steps"].as_array_mut().unwrap().iter_mut().find_map(|s| s.get_mut("request")).unwrap();
    request["id"] = json!(REQUEST);
    request["params"]["toolName"] = json!(tool);
    request["params"]["input"] = input.clone();
    request["params"]["options"] = options();
    script.to_string().replace("run-permission_deny", run)
}

struct ZCodeModel {
    facts: ModelFacts,
    root: PathBuf,
}
impl ModelReservation for ZCodeModel {
    fn facts(&self) -> &ModelFacts { &self.facts }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut environment = native::environment();
        for (name, file) in [("FN3_ZCODE_SCRIPT", "script.json"), ("FN3_FIXTURE_LOG", "frames.log")] {
            environment.insert(name.into(), self.root.join(file).display().to_string());
        }
        Ok(LaunchMaterial {
            executable: native::fixture().with_file_name(format!("fn3_zcode_probe{}", std::env::consts::EXE_SUFFIX)),
            args: args.to_vec(),
            cwd: self.root.clone(),
            environment,
        })
    }
}
/// The fixture owners, with a real process where theirs starts none.
struct ZCodeOwner {
    inner: Arc<Owners>,
    tool: &'static str,
    input: Value,
}
impl NativeAiPort for ZCodeOwner {
    fn metadata(&self, ctx: &AgentContext, query: &MetadataQuery) -> AgentResult<ModelFacts> { self.inner.metadata(ctx, query) }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(ZCodeModel {
            facts: ModelFacts {
                choice: request.choice.clone(), account: Value::Null, bound_usage: BoundUsage::Unknown,
                model: Value::Null, connection: Value::Null, credential_generation: "fixture".into(),
            },
            root: self.inner.root.clone(),
        })))
    }
}
impl NativeRunHost for ZCodeOwner {
    fn retained_handoff(&self, ctx: &AgentContext, previous: &dyn RunReservation, next: &dyn RunReservation) -> AgentResult<Box<dyn parked::RetainedHandoffAuthority>> {
        self.inner.retained_handoff(ctx, previous, next)
    }
    fn lock_admission(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> { self.inner.lock_admission(ctx, scope) }
    fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        let (runner, _, release) = native::runner();
        release.send(true).unwrap();
        Ok(Arc::new(LiveReservation { inner: self.inner.reserve(ctx, request)?, runner }))
    }
    fn recover(&self, ctx: &AgentContext, scope: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> { self.inner.recover(ctx, scope, binding) }
}
struct LiveReservation {
    inner: Arc<dyn RunReservation>,
    runner: Arc<native::FixtureRunner>,
}
impl RunReservation for LiveReservation {
    fn binding(&self) -> Value { self.inner.binding() }
    fn initial_policy(&self) -> AgentResult<Value> { self.inner.initial_policy() }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn request_stop(&self, answered: bool) -> AgentResult<()> { self.inner.request_stop(answered) }
    fn revoke(&self) -> AgentResult<()> { self.inner.revoke() }
    fn actor_authority(&self) -> Arc<dyn ActorAuthority> { Arc::new(native::Authority(Arc::new(true.into()))) }
    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner> { self.runner.clone() }
    fn authorize_effect(&self, capability: &str, input: &Value) -> AgentResult<()> { self.inner.authorize_effect(capability, input) }
    fn settle(&self, closed: bool, retained: bool) -> AgentResult<()> { self.inner.settle(closed, retained) }
}
impl ActorPlanOwner for ZCodeOwner {
    fn observe_result(&self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest, _: &dyn ModelReservation, _: &ActorResult) -> AgentResult<()> { Ok(()) }
    fn prepare(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, request: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        let root = &self.inner.root;
        std::fs::write(root.join("script.json"), script(&request.run_id, self.tool, &self.input)).unwrap();
        std::fs::write(root.join("zcode.cjs"), "x").unwrap();
        let input = json!({"workspaceRoot":root,"prompt":"Read the docs","selectedModelId":"zai-plan:glm-5.2","reasoningEffort":"low",
            "nativePermission":{"contractId":"zcode","value":"edit","native":{"mode":"edit"}}});
        let policy = json!({"workspace":{"id":"workspace_fixture","conversationId":"conversation_zcode","rootRef":format!("local:{}",root.display())},
            "modelChoice":{"connectionId":expected_connection_id(),"driverId":"zai-plan","harnessId":"zcode","modelId":"glm-5.2"}});
        let env: BTreeMap<String, String> = [("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), root.join("user-data").display().to_string())].into();
        let installation = Installation {
            ready: true, bundle_path: root.join("zcode.cjs"), provider_config_path: root.join("config.json"),
            builtin_provider_config_path: root.join("zcode-builtin.json"), version: "0.16.9".into(),
            from_bundle: true, runtime: None, reason: None,
        };
        let admitted = admit(
            &Request { input: &input, policy_context: &policy, run_id: Some(&request.run_id), workspace: root, env: &env },
            &|| installation.clone(),
            &|_| Ok("synthetic-zcode-key-0001".to_owned()),
        ).unwrap_or_else(|refusal| panic!("{refusal:?}"));
        Ok(NativeActorPlan::ZCode(zcode::ZCodeRun {
            helper: native::helper(), admitted, prompt: "Read the docs".into(), run_id: request.run_id.clone(),
            admission_timeout: zcode::ADMISSION_TIMEOUT, can_ask: true, mcp: None,
        }))
    }
}
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
}

struct Asked {
    temp: tempfile::TempDir,
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    run: String,
}
impl Asked {
    fn events(&self) -> Vec<Value> { self.runtime.store.read_run(&self.run).unwrap() }
    fn state(&self) -> Value { self.runtime.state(&self.ctx, &self.run).unwrap().try_value().unwrap() }
    /// What ZCode received as the answer to its request.
    fn answers(&self) -> Vec<Value> {
        std::fs::read_to_string(self.temp.path().join("frames.log")).unwrap_or_default().lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|frame| frame["id"] == REQUEST && frame.get("method").is_none())
            .map(|frame| frame["result"].clone()).collect()
    }
    /// The run's row in the running list: what waits for the person, and which card.
    fn engine_card(&self) -> Value {
        let response = RunsService::new(self.runtime.clone()).dispatch(&self.ctx, &AgentRequest {
            method: "GET".into(), path: "/api/codevalanche-desktop/agent/running".into(), query: BTreeMap::new(), query_pairs: vec![],
            headers: BTreeMap::new(), body: BodyState::Absent, cancelled: Arc::new(false.into()),
        }, &Lease).unwrap();
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        let row = body["runs"].as_array().unwrap().iter().find(|row| row["runId"] == self.run.as_str()).expect("the run is listed").clone();
        json!([row["needsAttention"], row["attentionId"]])
    }
    /// The card Studio builds from this run's own journal and state.
    fn studio_card(&self) -> Value {
        let input = self.temp.path().join("projection.json");
        std::fs::write(&input, json!({"state":self.state(),"events":self.events()}).to_string()).unwrap();
        let module = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../lib/agent/codevalancheAgentStudioPendingApproval.ts").canonicalize().unwrap();
        let output = std::process::Command::new(std::env::var_os("FN3_TEST_NODE").expect("set FN3_TEST_NODE to a Node executable"))
            .args(["--input-type=module", "-e", "import fs from 'node:fs'; import { pathToFileURL } from 'node:url';
                const { findCodevalancheAgentStudioPendingApproval: find } = await import(pathToFileURL(fs.realpathSync(process.argv[1])).href);
                const { state, events } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
                process.stdout.write(JSON.stringify(find(state, events)));"])
            .arg(module.to_str().unwrap().trim_start_matches(r"\\?\")).arg(&input).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        serde_json::from_slice(&output.stdout).unwrap()
    }
}
impl Drop for Asked {
    fn drop(&mut self) {
        // Closing the conversation ends its run and the ZCode kept after the answer.
        self.runtime.cancel_conversation_runs(&self.ctx, "workspace_fixture", "conversation_zcode", "fixture_finished");
        if !std::thread::panicking() {
            native::wait_until(|| self.runtime.execution_status(&self.ctx, &self.run).is_ok_and(|status| !status.running && !status.retained));
        }
    }
}

/// A run in which ZCode asked for this tool and is waiting.
fn ask(tool: &'static str, input: Value) -> Asked {
    let (temp, mut runtime, mut ctx, _, log) = execution_fixture(Arc::new(NativeActors), false);
    ctx.request_id = "request_zcode_web".into();
    let root = temp.path().to_path_buf();
    std::fs::create_dir_all(root.join("user-data")).unwrap();
    let owner = Arc::new(ZCodeOwner { inner: Arc::new(Owners { log, root: root.clone() }), tool, input });
    let services = &mut Arc::get_mut(&mut runtime).unwrap().services;
    services.ai = owner.clone();
    services.host = owner.clone();
    services.plans = owner;
    let run = runtime.admit(&ctx, &json!({"action":"start_run","serverRunId":"run_missions_zcode_web",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",root.display()),"conversationId":"conversation_zcode"},
        "acceptedPrompt":"Read the docs"})).unwrap().run_id;
    runtime.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Read the docs","modelChoice":{"connectionId":expected_connection_id(),"driverId":"zai-plan","modelId":"glm-5.2","harnessId":"zcode"}}})).unwrap();
    runtime.execute(&ctx, &run).unwrap();
    let asked = Asked { temp, runtime, ctx, run };
    native::wait_until(|| {
        let status = asked.state()["status"].clone();
        assert!(status != "failed" && status != "finished", "the run ended before ZCode asked: {:?}", asked.events().last());
        status == "waiting_approval"
    });
    asked
}

/// The request waits for the person, both selections show it, and the answer
/// given on that card is the one ZCode receives.
fn answered(tool: &'static str, input: Value, preview: &str, grant: &str, option: usize) {
    let asked = ask(tool, input);
    let events = asked.events();
    let requested: Vec<&Value> = events.iter().filter(|e| e["kind"] == "approval.requested").collect();
    assert_eq!(requested.len(), 1);
    let id = requested[0]["payload"]["approvalId"].clone();
    assert_eq!(asked.state()["pendingApprovalIds"], json!([id]));
    assert!(!events.iter().any(|e| matches!(e["kind"].as_str(), Some("approval.granted" | "approval.batched" | "approval.rejected"))));
    assert!(asked.answers().is_empty(), "nobody answered ZCode for the person");

    let studio = asked.studio_card();
    assert_eq!(
        json!({"engine":asked.engine_card(),"studio":studio["approvalId"]}),
        json!({"engine":["approval",id],"studio":id}),
        "{tool} waits for a person (scope {}), so both selections must show its card", requested[0]["payload"]["scope"]
    );
    assert!(studio["commandPreview"].as_str().is_some_and(|shown| shown.contains(preview)), "{studio}");
    assert_eq!(studio["allowAlways"]["scope"], "persistent", "{studio}");
    assert_eq!(asked.state()["status"], "waiting_approval", "showing the card decides nothing");

    asked.runtime.api_action(&asked.ctx, &asked.run, &json!({"action":"grant_approval","approvalId":studio["approvalId"],"scope":studio["scope"],
        "expectedRequestEventRef":studio["expectedRequestEventRef"],"expectedRequestRevision":studio["expectedRequestRevision"],"grant":grant})).unwrap();
    native::wait_until(|| !asked.answers().is_empty());
    assert_eq!(asked.answers(), vec![options()[option]["response"].clone()]);
    native::wait_until(|| asked.state()["status"] == "finished");
    assert_eq!(asked.studio_card(), Value::Null, "an answered card is gone");
}

#[test]
fn a_web_fetch_is_shown_and_allowed_once() {
    answered("WebFetch", json!({"url":"https://example.test/docs"}), "https://example.test/docs", "auto", 0);
}
#[test]
fn a_web_fetch_is_shown_and_always_allowed_by_zcodes_own_rule() {
    answered("WebFetch", json!({"url":"https://example.test/docs"}), "https://example.test/docs", "batch", 1);
}
#[test]
fn a_web_search_is_shown_and_denied() {
    answered("WebSearch", json!({"query":"release notes"}), "release notes", "deny", 2);
}
/// The same road for a request that was always shown.
#[test]
fn a_command_is_shown_and_denied() {
    answered("Bash", json!({"command":"npm test"}), "npm test", "deny", 2);
}
