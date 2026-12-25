//! n10 A3 v2 (RV2 K4): the shell's two answers the wake recovery stands on,
//! over a real runtime journal and the real FN-4 conversation scope:
//! `expected_run_id` names the run a start makes, and the admission lookup
//! (`payloads` + `runtime.receipt`, what `lookup_admission` calls) finds
//! that run for the same saved request and no run for another key.
use super::*;
use codevalanche_agent_runtime::{runtime::*, RealClock};
use codevalanche_missions::{Lifecycle, Ports, Project, Role, RunStart, Settings};
use std::sync::Arc;

#[allow(dead_code)]
#[path = "../../../native/rust/codevalanche-agent-runtime/tests/support/run_runtime.rs"]
mod runtime_support;

#[test]
fn n10_a3v2_k4_the_lookup_finds_the_run_of_the_same_request_and_no_other() {
    use crate::native_composition::missions::{payloads, ShellPorts};
    let f = Fixture::new();
    let conversation = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&f.ctx, &f.workspace, Some(&conversation), None).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: f.ctx.projects.profile_dir.join("journal-lookup"),
        owner_id: "lookup-fixture".into(),
        external_key: None,
        created_at: f.ctx.now.clone(),
    })
    .unwrap();
    let mut services = runtime_support::fixture_services(&scope.workspace_root);
    services.conversations = Arc::new(Fn4RunConversations);
    let runtime = NativeRuntime::new(store, services, Arc::new(RealClock));
    let project = Project {
        workspace_id: f.workspace.clone(),
        tenant_id: f.ctx.projects.tenant_id.clone(),
        owner_id: f.ctx.projects.owner_id.clone(),
        coordinator_conversation_id: conversation.clone(),
        lifecycle: Lifecycle::Active,
        model_id: None,
        settings: Settings::default(),
        settings_revision: 0,
        autonomy: None,
        autonomy_revision: 0,
        data_policy: None,
        data_policy_revision: 0,
        coordinator_run_id: None,
        revision: 0,
        migrated_from: None,
        created_at_ms: 0,
        updated_at_ms: 0,
    };
    let template = json!({
        "__rootRef": scope.workspace()["rootRef"],
        "selectedModelId": "claude-code:fixture-model",
        "modelChoice": {"harnessId": "claude-code", "connectionId": "fixture", "driverId": "fixture", "modelId": "fixture-model"},
        "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}},
    });
    let start = |key: &str, prompt: &str| RunStart {
        role: Role::Coordinator,
        key: key.into(),
        conversation_id: conversation.clone(),
        prompt: prompt.into(),
        display_prompt: prompt.into(),
        workspace_root: None, zone: Vec::new(),
    };
    let saved = start("missions-wake-batch:ws:1:1", "Two agents finished.");
    let (payload, first_tool) = payloads(&project, &template, &saved).unwrap();
    let ports = ShellPorts::new(runtime.clone(), f.ctx.projects.clone());
    assert_eq!(runtime.receipt(&f.ctx, &payload).unwrap(), None, "nothing admitted yet");

    let admitted = runtime.admit(&f.ctx, &payload).unwrap().run_id;
    assert_eq!(ports.expected_run_id(&saved).as_deref(), Some(admitted.as_str()), "the run a start makes is the one the shell names");
    assert_eq!(runtime.receipt(&f.ctx, &payload).unwrap().as_deref(), Some(admitted.as_str()), "the same saved request finds its run");

    let (again, _) = payloads(&project, &template, &start("missions-wake-batch:ws:1:1", "Two agents finished.")).unwrap();
    assert_eq!(runtime.receipt(&f.ctx, &again).unwrap().as_deref(), Some(admitted.as_str()), "rebuilt from the saved request after a restart");

    let (other, _) = payloads(&project, &template, &start("missions-wake-batch:ws:1:2", "Two agents finished.")).unwrap();
    assert_eq!(runtime.receipt(&f.ctx, &other).unwrap(), None, "another batch's key never finds this run");
    assert_ne!(ports.expected_run_id(&start("missions-wake-batch:ws:1:2", "x")).as_deref(), Some(admitted.as_str()));

    let (old, _) = payloads(&project, &template, &start("missions-wake:ws:1", "Two agents finished.")).unwrap();
    assert_eq!(runtime.receipt(&f.ctx, &old).unwrap(), None, "a 1.1.69 key never finds an A3 run");

    runtime.request_tool(&f.ctx, &admitted, &first_tool).unwrap();
    let mut project = project;
    project.coordinator_run_id = Some(admitted.clone());
    project.model_id = Some("claude-code:fixture-model".into());
    // N80: a Coordinator of an older version has turns but no saved model. It gets
    // the one of its last turn, once; the owner's own choice is never replaced.
    let kept = || codevalanche_conversations::conversations::get(&codevalanche_conversations::Context::new(f.ctx.projects.clone()), &f.workspace, &conversation).unwrap().unwrap();
    assert!(kept()["modelPreference"].is_null() && kept()["modelId"].is_null(), "{}", kept());
    let used = kept()["updatedAt"].clone();
    assert_eq!(crate::native_composition::missions::migrations::keep_last_coordinator_model(&ports, &project), Ok(true));
    assert_eq!(kept()["updatedAt"], used, "nobody used the conversation: it keeps its place and time");
    assert_eq!(kept()["modelPreference"]["modelChoice"]["modelId"], "fixture-model", "{}", kept());
    assert_eq!(crate::native_composition::missions::migrations::keep_last_coordinator_model(&ports, &project), Ok(false), "a second start writes nothing");
    let codex = json!({"harnessId":"codex","connectionId":"fixture-codex","driverId":"codex","modelId":"sol-fixture"});
    let conversations = codevalanche_conversations::Context::new(f.ctx.projects.clone());
    let pick = |effort: &str| {
        codevalanche_conversations::conversations::update(
            &conversations, &f.workspace, &conversation,
            &json!({"modelPreference":{"modelChoice":codex,"reasoningEffort":effort}}),
        ).unwrap();
    };
    pick("high");
    let next = start("missions-wake-batch:ws:2:1", "Use the next choice.");
    let mut selected_project = project.clone();
    selected_project.settings.coordinator_target = ports.coordinator_wake_target(&project).unwrap();
    let frozen = codevalanche_missions::wake_batches::SavedWakeRequest::of(&next, &selected_project);
    pick("low");
    let new_choice = ports.coordinator_wake_target(&project).unwrap().unwrap();
    assert_eq!(new_choice["reasoningEffort"], "low");
    // Automatic picked after "Restart with another model": the restart's model is over.
    let mut restarted = project.clone();
    restarted.settings.coordinator_target = Some(json!({"selectedModelId":"codex:sol-fixture","modelChoice":codex,"reasoningEffort":"high","pickerAtRestart":ports.coordinator_picker_snapshot(&project).unwrap()}));
    let chosen = ports.coordinator_wake_target(&restarted).unwrap();
    assert_eq!(chosen, restarted.settings.coordinator_target, "until the owner picks again");
    let automatic = json!({"kind":"agent_default","harnessId":"claude-code","connectionId":"fixture-claude","driverId":"anthropic-cli"});
    codevalanche_conversations::conversations::update(&conversations, &f.workspace, &conversation, &json!({"modelPreference":{"modelChoice":automatic,"reasoningEffort":null}})).unwrap();
    restarted.settings.coordinator_target = ports.coordinator_wake_target(&restarted).unwrap();
    let (wake, wake_tool) = payloads(&restarted, &ports.template(&restarted).unwrap(), &start("missions-wake-batch:ws:3:1", "On Automatic.")).unwrap();
    assert_eq!(wake["engine"]["modelChoice"], automatic);
    for field in ["selectedModelId", "reasoningEffort"] {
        assert!(wake["engine"].get(field).is_none() && wake_tool["toolInput"].get(field).is_none(), "{field}");
    }
    let saved_project = frozen.project_as_saved(&project);
    let next_template = ports.template(&saved_project).unwrap();
    let (next_run, next_tool) = payloads(&saved_project, &next_template, &frozen.run_start()).unwrap();
    assert_eq!(next_run["engine"]["modelChoice"], codex);
    assert_eq!(next_tool["toolInput"]["selectedModelId"], "codex:sol-fixture");
    assert_eq!(next_tool["toolInput"]["reasoningEffort"], "high");
    assert_eq!(runtime.hosted_run_view(&admitted).unwrap().unwrap().state["toolCalls"][0]["input"]["selectedModelId"], "claude-code:fixture-model");

    runtime.cancel(&f.ctx, &admitted, "fixture_first_turn_settled").unwrap();
    let next_id = runtime.admit(&f.ctx, &next_run).unwrap().run_id;
    assert_ne!(next_id, admitted);
    runtime.request_tool(&f.ctx, &next_id, &next_tool).unwrap();
    let next_view = runtime.hosted_run_view(&next_id).unwrap().unwrap();
    let committed_request = &next_view.state["toolCalls"][0];
    assert_eq!(committed_request["capabilityId"], "external_agent.run");
    assert_eq!(committed_request["input"]["selectedModelId"], "codex:sol-fixture");
    assert_eq!(committed_request["input"]["reasoningEffort"], "high");
}

#[path = "takeover_cut_turn_tests.rs"]
mod takeover_cut_turn_tests;
/// N03 (23 Dec 2026): the app closes while an agent works, the agent goes on in
/// a new turn and finishes it. The turn the restart cut off never gets an end in
/// the journal, and it held the agent's merge as "a new turn runs" for ever.
#[test]
fn n03_a_turn_cut_off_by_a_restart_and_left_behind_by_a_later_one_holds_no_merge() {
    use crate::native_composition::missions::{payloads, ShellPorts};
    use codevalanche_agent_runtime::runtime::operations::append_tool;
    let f = Fixture::new();
    let conversation = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let elsewhere = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&f.ctx, &f.workspace, Some(&conversation), None).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: f.ctx.projects.profile_dir.join("journal-n03"),
        owner_id: "n03-fixture".into(),
        external_key: None,
        created_at: f.ctx.now.clone(),
    })
    .unwrap();
    let mut services = runtime_support::fixture_services(&scope.workspace_root);
    services.conversations = Arc::new(Fn4RunConversations);
    let runtime = NativeRuntime::new(store, services, Arc::new(RealClock));
    let project = Project {
        workspace_id: f.workspace.clone(),
        tenant_id: f.ctx.projects.tenant_id.clone(),
        owner_id: f.ctx.projects.owner_id.clone(),
        coordinator_conversation_id: conversation.clone(),
        lifecycle: Lifecycle::Active,
        model_id: None,
        settings: Settings::default(),
        settings_revision: 0,
        autonomy: None,
        autonomy_revision: 0,
        data_policy: None,
        data_policy_revision: 0,
        coordinator_run_id: None,
        revision: 0,
        migrated_from: None,
        created_at_ms: 0,
        updated_at_ms: 0,
    };
    let template = json!({
        "__rootRef": scope.workspace()["rootRef"],
        "selectedModelId": "claude-code:fixture-model",
        "modelChoice": {"harnessId": "claude-code", "connectionId": "fixture", "driverId": "fixture", "modelId": "fixture-model"},
        "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}},
    });
    let ports = ShellPorts::new(runtime.clone(), f.ctx.projects.clone());
    let admitted = |chat: &str| ports.conversation_admitted(&project, chat);
    let turn = |chat: &str, key: &str| {
        let (run, tool) = payloads(&project, &template, &RunStart {
            role: Role::Coordinator, key: key.into(), conversation_id: chat.into(),
            prompt: key.into(), display_prompt: key.into(), workspace_root: None, zone: Vec::new(),
        }).unwrap();
        let id = runtime.admit(&f.ctx, &run).unwrap().run_id;
        runtime.request_tool(&f.ctx, &id, &tool).unwrap();
        id
    };
    let cut_off = |run: &str| {
        let events = runtime.store.read_run(run).unwrap();
        let tool = events.iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
        let ids = json!({"toolCallId": tool["toolCallId"], "capabilityId": tool["capabilityId"], "providerId": tool["providerId"]});
        let (owner, instance) = (tool["operation"]["ownerId"].as_str().unwrap(), tool["operation"]["runtimeInstanceId"].as_str().unwrap());
        append_tool(&runtime.store, run, "tool.started", &ids, &f.ctx.now, owner, instance).unwrap();
        let mut failed = ids;
        failed["error"] = json!({"code": "external_agent_interrupted_by_runtime_restart", "message": "Codevalanche restarted while the external agent was running."});
        append_tool(&runtime.store, run, "tool.failed", &failed, &f.ctx.now, owner, instance).unwrap();
        assert_eq!(runtime.hosted_run_view(run).unwrap().unwrap().state["status"], "interrupted");
    };

    let first = turn(&conversation, "missions-n03:first");
    cut_off(&first);
    assert_eq!(admitted(&conversation), Some(true), "nothing went on from it yet: it is still the agent's own turn");
    let other = turn(&elsewhere, "missions-n03:elsewhere");
    runtime.cancel(&f.ctx, &other, "fixture_settled").unwrap();
    assert_eq!(admitted(&conversation), Some(true), "a turn of another conversation leaves nothing behind here");

    let second = turn(&conversation, "missions-n03:second");
    assert_eq!(admitted(&conversation), Some(true), "the turn that went on is still open");
    runtime.cancel(&f.ctx, &second, "fixture_settled").unwrap();
    assert_eq!(admitted(&conversation), Some(false), "the later turn ended: the cut off one holds nothing");

    // Only a cut off turn is left behind: an older one that waits or works holds the merge.
    let waiting = turn(&elsewhere, "missions-n03:waiting");
    let after = turn(&elsewhere, "missions-n03:after");
    runtime.cancel(&f.ctx, &after, "fixture_settled").unwrap();
    assert_eq!(admitted(&elsewhere), Some(true), "{waiting} never ended and was not cut off");
}

#[path = "probe_n_open_run_tests.rs"]
mod probe_n_open_run_tests;
