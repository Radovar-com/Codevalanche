//! N03: a turn the app's restart cut stays `interrupted` in the run journal.
//! When the restarted turn has already finished, the shell must not go on
//! telling the engine that the conversation still has an open run: the merge
//! and "Continue" wait for that answer.
use super::*;
use crate::native_composition::missions::{payloads, ShellPorts};
use codevalanche_agent_runtime::runtime::operations;

struct World {
    f: Fixture,
    conversation: String,
    project: Project,
    template: Value,
    runtime: Arc<NativeRuntime>,
}

fn world() -> World {
    let f = Fixture::new();
    let coordinator = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let conversation = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&f.ctx, &f.workspace, Some(&conversation), None).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: f.ctx.projects.profile_dir.join("journal-open-run"),
        owner_id: "open-run-fixture".into(),
        external_key: None,
        created_at: f.ctx.now.clone(),
    }).unwrap();
    let mut services = runtime_support::fixture_services(&scope.workspace_root);
    services.conversations = Arc::new(Fn4RunConversations);
    services.actors = Arc::new(runtime_support::CompletedActor);
    let runtime = NativeRuntime::new(store, services, Arc::new(RealClock));
    let project = Project {
        workspace_id: f.workspace.clone(), tenant_id: f.ctx.projects.tenant_id.clone(), owner_id: f.ctx.projects.owner_id.clone(),
        coordinator_conversation_id: coordinator, lifecycle: Lifecycle::Active, model_id: None,
        settings: Settings::default(), settings_revision: 0, autonomy: None, autonomy_revision: 0,
        data_policy: None, data_policy_revision: 0, coordinator_run_id: None, revision: 0,
        migrated_from: None, created_at_ms: 0, updated_at_ms: 0,
    };
    let template = json!({
        "__rootRef": scope.workspace()["rootRef"],
        "selectedModelId": "claude-code:fixture-model",
        "modelChoice": {"harnessId": "claude-code", "connectionId": "fixture", "driverId": "fixture", "modelId": "fixture-model"},
        "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}},
    });
    World { f, conversation, project, template, runtime }
}

impl World {
    /// The payloads Missions itself makes for an agent's turn.
    fn turn(&self, key: &str, prompt: &str) -> (Value, Value) {
        payloads(&self.project, &self.template, &RunStart {
            role: Role::Agent, key: key.into(), conversation_id: self.conversation.clone(),
            prompt: prompt.into(), display_prompt: prompt.into(), workspace_root: None, zone: Vec::new(),
        }).unwrap()
    }
    fn status(&self, run: &str) -> Value {
        self.runtime.state(&self.f.ctx, run).unwrap().try_value().unwrap()["status"].clone()
    }
    /// The agent works in a turn, the app closes, and the next start of the
    /// app (a new runtime over the same journal) reconciles that turn.
    fn turn_cut_by_the_restart(mut self) -> (Self, String) {
        let (start, tool) = self.turn("missions-agent:first", "Write the part.");
        let run = self.runtime.admit(&self.f.ctx, &start).unwrap().run_id;
        self.runtime.request_tool(&self.f.ctx, &run, &tool).unwrap();
        let asked = self.runtime.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
        let ids = json!({"toolCallId": asked["toolCallId"], "capabilityId": asked["capabilityId"], "providerId": asked["providerId"]});
        operations::append_tool(&self.runtime.store, &run, "tool.started", &ids, &self.f.ctx.now,
            asked["operation"]["ownerId"].as_str().unwrap(), asked["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
        let NativeRuntime { store, services, clock, .. } = Arc::try_unwrap(self.runtime).ok().expect("one owner of the runtime");
        self.runtime = NativeRuntime::new(store, services, clock);
        self.runtime.reconcile(&self.f.ctx, &run).unwrap();
        assert_eq!(self.status(&run), "interrupted");
        (self, run)
    }
    fn finished_turn(&self, key: &str) -> String {
        let (start, tool) = self.turn(key, "Start again where you stopped.");
        let run = self.runtime.start_hosted_run(&self.f.ctx, &start, &tool).unwrap_or_else(|e| panic!("the turn starts: {e:?}"));
        runtime_support::wait_settled(&self.runtime, &self.f.ctx, &run);
        assert_eq!(self.status(&run), "finished");
        run
    }
    fn open_run(&self) -> Option<bool> {
        ShellPorts::new(self.runtime.clone(), self.f.ctx.projects.clone()).conversation_admitted(&self.project, &self.conversation)
    }
}

#[test]
fn probe_n03_a_turn_restarted_and_finished_leaves_no_open_run() {
    let (w, cut) = world().turn_cut_by_the_restart();
    let restarted = w.finished_turn("missions-agent:restarted");
    assert_ne!(cut, restarted);
    assert_eq!(w.open_run(), Some(false),
        "the restarted turn finished and nothing runs, but the turn the restart cut (status {}) still counts as open", w.status(&cut));
}

#[test]
fn probe_n03_control_a_finished_turn_is_not_open_and_a_new_one_is() {
    let w = world();
    w.finished_turn("missions-agent:first");
    assert_eq!(w.open_run(), Some(false), "nothing was cut: the finished turn is no open run");
    // Also after a cut turn, a turn just admitted is an open run.
    let (w, _) = world().turn_cut_by_the_restart();
    let (start, _) = w.turn("missions-agent:restarted", "Start again where you stopped.");
    w.runtime.admit(&w.f.ctx, &start).unwrap();
    assert_eq!(w.open_run(), Some(true), "the restarted turn is admitted and has not ended");
}
