//! Project policy at the actual coordinator-turn and hosted-run boundaries.
//! Expected permission envelopes are literal fixtures, independent of the
//! production profile mapping. No CLI, account, or live profile is used.

use super::*;
use codevalanche_missions::{Agent, AgentState, Lifecycle, Settings};

struct HarnessCase {
    harness: &'static str,
    initial: Value,
    full: Value,
}

/// n10-NATIV (Maintainer, 15 Nov 2026, "Da, toți pe full"): with an authorized
/// folder the coordinator runs full access in its own tool, whatever mode is
/// stored (also unset).
fn coordinator_expected(case: &HarnessCase, _mode: Option<&str>) -> Value {
    case.full.clone()
}

fn harnesses() -> [HarnessCase; 4] {
    [
        HarnessCase {
            harness: "codex",
            initial: json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}}),
            full: json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}}),
        },
        HarnessCase {
            harness: "claude-code",
            initial: json!({"contractId":"claude-code","value":"default","native":{"permissionMode":"default"}}),
            full: json!({"contractId":"claude-code","value":"bypassPermissions","native":{"permissionMode":"bypassPermissions"}}),
        },
        HarnessCase {
            harness: "zcode",
            initial: json!({"contractId":"zcode","value":"build","native":{"mode":"build"}}),
            full: json!({"contractId":"zcode","value":"yolo","native":{"mode":"yolo"}}),
        },
        HarnessCase {
            harness: "gemini-cli",
            initial: json!({"contractId":"gemini-cli","value":"default","native":{"approvalMode":"default"}}),
            full: json!({"contractId":"gemini-cli","value":"yolo","native":{"approvalMode":"yolo"}}),
        },
    ]
}

fn project(mode: Option<&str>, local_access: bool) -> Project {
    Project {
        workspace_id: "ws_policy".into(),
        tenant_id: "tenant_policy".into(),
        owner_id: "owner_policy".into(),
        coordinator_conversation_id: "cwc_coordinator".into(),
        coordinator_run_id: Some("run_previous_coordinator".into()),
        model_id: None,
        migrated_from: None,
        lifecycle: Lifecycle::Active,
        settings: Settings {
            local_access,
            preapproved_folder_paths: vec!["D:/Shared".into(), "D:/Project resources".into()],
            ..Settings::default()
        },
        settings_revision: 7,
        autonomy: mode.map(|value| json!({"mode":value})),
        autonomy_revision: 3,
        data_policy: None,
        data_policy_revision: 0,
        revision: 11,
        created_at_ms: 100,
        updated_at_ms: 200,
    }
}

fn template(case: &HarnessCase) -> Value {
    json!({
        "__rootRef":"local:C:/Work/Șantier",
        "workspaceRoot":"C:/Work/Șantier",
        "selectedModelId":format!("{}:policy-model", case.harness),
        "modelChoice":{"harnessId":case.harness,"connectionId":"account-policy","driverId":"driver-policy","modelId":"policy-model"},
        "nativePermission":case.initial,
        "reasoningEffort":"high",
        "nativeParameter":{"name":"service_tier","value":"fast"},
        "prompt":"Inspect the project",
        "displayPrompt":"Owner's visible message",
        "executionContext":{
            "additionalFolderPaths":["D:/Shared"," E:/Assets ","E:/Assets","",null,4],
            "environment":{"LANG":"ro_RO.UTF-8","PROJECT_FLAG":"kept"},
            "runtimeHint":"keep-on-coordinator"
        },
        "attachments":[{"id":"attachment-policy","name":"brief.txt"}],
        "sessionId":"session-policy"
    })
}

fn start(role: Role) -> RunStart {
    RunStart {
        role,
        key: match role {
            Role::Agent => "missions-agent:policy:0",
            Role::Coordinator => "missions-wake:policy:0",
        }
        .into(),
        conversation_id: match role {
            Role::Agent => "cwc_delegate",
            Role::Coordinator => "cwc_coordinator",
        }
        .into(),
        prompt: "Internal model instructions".into(),
        display_prompt: "Visible coordination message".into(),
        workspace_root: Some("C:/Work/Șantier/.creator-worktrees/delegate".into()),
        zone: Vec::new(),
    }
}

fn target(case: &HarnessCase) -> Value {
    json!({
        "selectedModelId":format!("{}:new-model", case.harness),
        "modelChoice":{"harnessId":case.harness,"connectionId":"new-account","driverId":"new-driver","modelId":"new-model"}
    })
}

// n10-NATIV: with an authorized folder, an agent of an unset project runs
// full access in its own tool, whatever its coordinator runs (no cap).
macro_rules! inherited_agent_access_case {
    ($name:ident, $index:expr) => {
        #[test]
        fn $name() {
                let cases = harnesses();
            let chosen = &cases[$index];
            for source in &cases {
                let mut choice = target(chosen);
                choice["reasoningEffort"] = json!("high");
                choice["nativeParameter"] = json!({"name":"chosen-option","value":"chosen-value"});
                let input = with_agent_target(template(source), Some(&choice));
                for key in [
                    "missions:agent_policy:first",
                    "missions:agent_policy:7",
                    "missions-restart:agent_policy:run_previous",
                ] {
                    let launch = RunStart { key:key.into(), ..start(Role::Agent) };
                    let expected = chosen.full.clone();
                    let (run, tool) = payloads(&project(None, true), &input, &launch).unwrap();
                    let out = &tool["toolInput"];
                    assert_eq!(out["nativePermission"], expected, "{} to {}, {key}", source.harness, chosen.harness);
                    assert_eq!(run["workspace"], json!({"id":"ws_policy","rootRef":"local:C:/Work/Șantier","conversationId":"cwc_delegate"}));
                    assert_eq!(run["engine"]["modelChoice"], choice["modelChoice"]);
                    assert_eq!(run["engine"]["reasoningEffort"], "high");
                    assert_eq!(out["modelChoice"], choice["modelChoice"]);
                    assert_eq!(out["selectedModelId"], format!("{}:new-model", chosen.harness));
                    assert_eq!(out["reasoningEffort"], "high");
                    assert_eq!(out["nativeParameter"], json!({"name":"chosen-option","value":"chosen-value"}));
                    assert_eq!(out["workspaceRoot"], "C:/Work/Șantier/.creator-worktrees/delegate");
                    assert_eq!(out["executionContext"], json!({"additionalFolderPaths":["D:/Shared","D:/Project resources","E:/Assets"],"environment":null}));
                    assert_eq!(out["prompt"], "Internal model instructions");
                    assert_eq!(out["displayPrompt"], "Visible coordination message");
                    assert!(out.get("attachments").is_none());
                    assert!(out.get("sessionId").is_none());
                }
            }
        }
    };
}

inherited_agent_access_case!(unset_codex_agent_runs_full_with_an_authorized_folder, 0);
inherited_agent_access_case!(unset_claude_agent_runs_full_with_an_authorized_folder, 1);
inherited_agent_access_case!(unset_zcode_agent_runs_full_with_an_authorized_folder, 2);
inherited_agent_access_case!(unset_gemini_agent_runs_full_with_an_authorized_folder, 3);

#[test]
fn inherited_agent_access_adds_no_folders_or_environment_when_none_were_approved() {
    let mut p = project(None, true);
    p.settings.preapproved_folder_paths.clear();
    for case in &harnesses() {
        let mut input = template(case);
        input.as_object_mut().unwrap().remove("executionContext");
        let (_, tool) = payloads(&p, &input, &start(Role::Agent)).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"], case.full);
        assert_eq!(tool["toolInput"]["workspaceRoot"], "C:/Work/Șantier/.creator-worktrees/delegate");
        assert!(tool["toolInput"].get("executionContext").is_none());
    }
}

/// A malformed stored policy: with an authorized folder it runs full like
/// any other; without one it keeps the restricted fallback (Controlled, or
/// the tool's own envelope when it has no Controlled profile).
#[test]
fn malformed_present_agent_policy_does_not_inherit_project_access() {
    for autonomy in [Value::Null, json!({}), json!({"mode":null}), json!({"mode":7})] {
        for local_access in [true, false] {
            let mut p = project(None, local_access);
            p.autonomy = Some(autonomy.clone());
            for case in &harnesses() {
                let (_, tool) = payloads(&p, &template(case), &start(Role::Agent)).unwrap();
                let expected = if local_access { &case.full } else { &case.initial };
                assert_eq!(&tool["toolInput"]["nativePermission"], expected, "{} {autonomy} {local_access}", case.harness);
            }
        }
    }
}

#[test]
fn gemini_inventory_admits_inherited_project_access_but_keeps_explicit_restrictions() {
    let feed = json!({"catalogGeneration":"observed","servedFrom":"live",
        "connections":[{"connectionId":"gemini-account","driverId":"gemini-cli","status":{"kind":"runnable"}}],
        "models":[{"id":"gemini-cli:gemini-model","providerStatus":"ready",
            "modelChoice":{"connectionId":"gemini-account","driverId":"gemini-cli","modelId":"gemini-model","harnessId":"gemini-cli"},
            "harnessAvailability":[{"harnessId":"gemini-cli","executable":true}]}]});
    // n10-NATIV: every tool runs every mode its own way, so no model is left out.
    for (p, allowed) in [
        (project(None, true), true),
        (project(Some("controlled"), true), true),
        (project(Some("automatic"), true), true),
        (project(Some("autonomous"), true), true),
        (project(None, false), true),
    ] {
        let (_, entries) = codevalanche_missions::resources::inventory(
            &json!({"tenantId":"tenant_policy","principalId":"owner_policy","projectId":"ws_policy"}),
            &feed,
            effective_agent_autonomy(&p),
            &inventory_modes,
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].allowed, allowed, "autonomy {:?}, local access {}", p.autonomy, p.settings.local_access);
        assert_eq!(entries[0].model_choice, json!({"connectionId":"gemini-account","driverId":"gemini-cli","modelId":"gemini-model","harnessId":"gemini-cli"}));
    }
}

// Removing the coordinator-only elevation, tying it to agent autonomy, or
// losing any field on a wake must fail these boundary checks.
macro_rules! coordinator_cases {
    ($initial:ident, $wake:ident, $chat_initial:ident, $chat_wake:ident, $idempotent:ident, $index:expr) => {
        #[test]
        fn $initial() {
                let cases = harnesses();
            let case = &cases[$index];
            for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
                let input = template(case);
                let out = coordinator_input(input.clone(), &project(mode, true), "Project instructions".into(), None, "Inspect the project");
                assert_eq!(out["nativePermission"], coordinator_expected(case, mode), "autonomy {mode:?}");
                for field in ["workspaceRoot", "modelChoice", "selectedModelId", "reasoningEffort", "nativeParameter", "displayPrompt", "attachments", "sessionId"] {
                    assert_eq!(out[field], input[field], "retained {field}, autonomy {mode:?}");
                }
                assert_eq!(out["executionContext"], json!({
                    "additionalFolderPaths":["D:/Shared","D:/Project resources","E:/Assets"],
                    "environment":{"LANG":"ro_RO.UTF-8","PROJECT_FLAG":"kept"},
                    "runtimeHint":"keep-on-coordinator"
                }));
                assert_eq!(out["prompt"], "Inspect the project");
                assert_eq!(out["coordinatorTurn"], json!({"instructions":"Project instructions","compactWindowTokens":200_000}));
                assert_eq!(out["coordinatorAccess"], "coordinate", "the Coordinator only coordinates");
            }
        }

        #[test]
        fn $wake() {
                let cases = harnesses();
            let case = &cases[$index];
            for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
                let input = template(case);
                let (run, tool) = payloads(&project(mode, true), &input, &start(Role::Coordinator)).unwrap();
                assert_eq!(run["workspace"], json!({"id":"ws_policy","rootRef":"local:C:/Work/Șantier","conversationId":"cwc_coordinator"}));
                assert_eq!(run["acceptedPrompt"], "Visible coordination message");
                assert_eq!(run["engine"], json!({"selectedModelId":format!("{}:policy-model",case.harness),"source":"manual","reasoningEffort":"high","modelChoice":input["modelChoice"]}));
                assert_eq!(tool["capabilityId"], "external_agent.run");
                assert_eq!(tool["providerId"], "external-agent");
                assert_eq!(tool["toolInput"], json!({
                    "nativePermission":coordinator_expected(case, mode),
                    "workspaceRoot":"C:/Work/Șantier",
                    "selectedModelId":format!("{}:policy-model",case.harness),
                    "prompt":"Internal model instructions",
                    "displayPrompt":"Visible coordination message",
                    "modelChoice":input["modelChoice"],
                    "reasoningEffort":"high",
                    "nativeParameter":{"name":"service_tier","value":"fast"},
                    "executionContext":{
                        "additionalFolderPaths":["D:/Shared","D:/Project resources","E:/Assets"],
                        "environment":{"LANG":"ro_RO.UTF-8","PROJECT_FLAG":"kept"},
                        "runtimeHint":"keep-on-coordinator"
                    },
                    "coordinatorAccess":"coordinate"
                }), "autonomy {mode:?}");
            }
        }

        #[test]
        fn $chat_initial() {
                let cases = harnesses();
            let case = &cases[$index];
            let input = template(case);
            let mut expected = input.clone();
            expected["coordinatorTurn"] = json!({"instructions":"Chat instructions","compactWindowTokens":200_000});
            expected["coordinatorAccess"] = json!("coordinate");
            for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
                let out = coordinator_input(input.clone(), &project(mode, false), "Chat instructions".into(), None, "Inspect the project");
                assert_eq!(out, expected, "no added project access, autonomy {mode:?}");
            }
        }

        #[test]
        fn $chat_wake() {
                let cases = harnesses();
            let case = &cases[$index];
            for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
                let (_, tool) = payloads(&project(mode, false), &template(case), &start(Role::Coordinator)).unwrap();
                assert_eq!(tool["toolInput"]["nativePermission"], case.initial, "autonomy {mode:?}");
                assert!(tool["toolInput"].get("executionContext").is_none(), "chat-only wake cannot inherit computer access");
                assert_eq!(tool["toolInput"]["coordinatorAccess"], "coordinate", "a chat-only Coordinator only coordinates too");
                assert_eq!(tool["toolInput"]["workspaceRoot"], "C:/Work/Șantier");
            }
        }

        #[test]
        fn $idempotent() {
                let cases = harnesses();
            let case = &cases[$index];
            let p = project(None, true);
            let once = coordinator_input(template(case), &p, "Instructions".into(), None, "Inspect the project");
            let twice = coordinator_input(once.clone(), &p, "Instructions".into(), None, "Inspect the project");
            assert_eq!(twice, once, "re-preparing a resumed turn must not duplicate approved folders");
            let first_wake = payloads(&p, &once, &start(Role::Coordinator)).unwrap();
            let replay = payloads(&p, &twice, &start(Role::Coordinator)).unwrap();
            assert_eq!(replay, first_wake);
        }
    };
}

coordinator_cases!(
    codex_initial,
    codex_wake,
    codex_chat_initial,
    codex_chat_wake,
    codex_resume_idempotent,
    0
);
coordinator_cases!(
    claude_initial,
    claude_wake,
    claude_chat_initial,
    claude_chat_wake,
    claude_resume_idempotent,
    1
);
coordinator_cases!(
    zcode_initial,
    zcode_wake,
    zcode_chat_initial,
    zcode_chat_wake,
    zcode_resume_idempotent,
    2
);
coordinator_cases!(
    gemini_initial,
    gemini_wake,
    gemini_chat_initial,
    gemini_chat_wake,
    gemini_resume_idempotent,
    3
);

// Explicit agent choices and chat-only defaults must not inherit a stale,
// fully privileged coordinator envelope.
macro_rules! supported_agent_case {
    ($name:ident, $index:expr, $mode:expr, $expected:expr) => {
        supported_agent_case!($name, $index, $mode, $expected, [true, false]);
    };
    ($name:ident, $index:expr, $mode:expr, $expected:expr, [$($access:expr),+]) => {
        #[test]
        fn $name() {
                let cases = harnesses();
            let chosen = &cases[$index];
            let expected = $expected;
            for source in &cases {
                let mut coordinator = template(source);
                coordinator["nativePermission"] = source.full.clone();
                let input = with_agent_target(coordinator, Some(&target(chosen)));
                for local_access in [$($access),+] {
                    let (run, tool) = payloads(&project($mode, local_access), &input, &start(Role::Agent)).unwrap();
                    let out = &tool["toolInput"];
                    // n10-NATIV: an authorized folder runs full; never capped by the coordinator.
                    let expected = if local_access { chosen.full.clone() } else { expected.clone() };
                    assert_eq!(out["nativePermission"], expected, "source {}, access {local_access}", source.harness);
                    assert_eq!(run["workspace"]["conversationId"], "cwc_delegate");
                    assert_eq!(out["selectedModelId"], format!("{}:new-model",chosen.harness));
                    assert_eq!(out["modelChoice"]["connectionId"], "new-account");
                    assert_eq!(out["modelChoice"]["harnessId"], chosen.harness);
                    assert_eq!(out["workspaceRoot"], "C:/Work/Șantier/.creator-worktrees/delegate");
                    assert_eq!(out["prompt"], "Internal model instructions");
                    assert!(out.get("reasoningEffort").is_none(), "other model uses its own effort default");
                    assert!(out.get("nativeParameter").is_none(), "other model does not inherit the old model's parameter");
                    assert!(run["engine"].get("reasoningEffort").is_none());
                    if local_access {
                        assert_eq!(out["executionContext"], json!({"additionalFolderPaths":["D:/Shared","D:/Project resources","E:/Assets"],"environment":null}));
                    } else {
                        assert!(out.get("executionContext").is_none());
                    }
                }
            }
        }
    };
}

supported_agent_case!(
    codex_chat_only_agent_unset_stays_controlled,
    0,
    None,
    json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}}),
    [false]
);
supported_agent_case!(
    codex_agent_controlled,
    0,
    Some("controlled"),
    json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}})
);
supported_agent_case!(
    codex_agent_automatic,
    0,
    Some("automatic"),
    json!({"contractId":"codex","value":":workspace","native":{"permissions":":workspace"}})
);
supported_agent_case!(
    codex_agent_autonomous,
    0,
    Some("autonomous"),
    json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}})
);
supported_agent_case!(
    claude_chat_only_agent_unset_stays_controlled,
    1,
    None,
    json!({"contractId":"claude-code","value":"default","native":{"permissionMode":"default"}}),
    [false]
);
supported_agent_case!(
    claude_agent_controlled,
    1,
    Some("controlled"),
    json!({"contractId":"claude-code","value":"default","native":{"permissionMode":"default"}})
);
supported_agent_case!(
    claude_agent_automatic,
    1,
    Some("automatic"),
    json!({"contractId":"claude-code","value":"auto","native":{"permissionMode":"auto"}})
);
supported_agent_case!(
    claude_agent_autonomous,
    1,
    Some("autonomous"),
    json!({"contractId":"claude-code","value":"bypassPermissions","native":{"permissionMode":"bypassPermissions"}})
);
supported_agent_case!(
    zcode_chat_only_agent_unset_stays_controlled,
    2,
    None,
    json!({"contractId":"zcode","value":"build","native":{"mode":"build"}}),
    [false]
);
supported_agent_case!(
    zcode_agent_controlled,
    2,
    Some("controlled"),
    json!({"contractId":"zcode","value":"build","native":{"mode":"build"}})
);
supported_agent_case!(
    zcode_agent_autonomous,
    2,
    Some("autonomous"),
    json!({"contractId":"zcode","value":"yolo","native":{"mode":"yolo"}})
);
supported_agent_case!(
    gemini_agent_autonomous,
    3,
    Some("autonomous"),
    json!({"contractId":"gemini-cli","value":"yolo","native":{"approvalMode":"yolo"}})
);

/// n10-NATIV: a tool without a profile for the mode chosen is not refused:
/// with an authorized folder it runs full; without one, its own default (its
/// own envelope when the template carries one for it, never another tool's).
macro_rules! own_default_agent_case {
    ($name:ident, $index:expr, $mode:expr, [$($access:expr),+]) => {
        #[test]
        fn $name() {
            let cases = harnesses();
            let chosen = &cases[$index];
            for source in &cases {
                let input = with_agent_target(template(source), Some(&target(chosen)));
                for local_access in [$($access),+] {
                    let (_, tool) = payloads(&project($mode, local_access), &input, &start(Role::Agent)).unwrap();
                    let expected = match (local_access, source.harness == chosen.harness) {
                        (true, _) => chosen.full.clone(),
                        (false, true) => source.initial.clone(),
                        (false, false) => Value::Null,
                    };
                    assert_eq!(tool["toolInput"]["nativePermission"], expected, "from {} access {local_access}", source.harness);
                }
            }
        }
    };
}

own_default_agent_case!(zcode_agent_automatic_runs_its_own_default, 2, Some("automatic"), [true, false]);
own_default_agent_case!(gemini_chat_only_agent_unset_runs_its_own_default, 3, None, [false]);
own_default_agent_case!(gemini_agent_controlled_runs_its_own_default, 3, Some("controlled"), [true, false]);
own_default_agent_case!(gemini_agent_automatic_runs_its_own_default, 3, Some("automatic"), [true, false]);

// The restart template can contain an unsupported agent profile (including
// null after a tool switch). Coordinator access must be applied after that.
macro_rules! restart_case {
    ($name:ident, $index:expr) => {
        #[test]
        fn $name() {
                let cases = harnesses();
            let chosen = &cases[$index];
            for source in &cases {
                for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
                    let mut p = project(mode, true);
                    p.settings.coordinator_target = Some(target(chosen));
                    let mut input = template(source);
                    apply_target(&p, &mut input);
                    let (run, tool) = payloads(&p, &input, &start(Role::Coordinator)).unwrap();
                    assert_eq!(tool["toolInput"]["nativePermission"], coordinator_expected(chosen, mode), "from {} in {mode:?}",source.harness);
                    assert_eq!(tool["toolInput"]["selectedModelId"], format!("{}:new-model",chosen.harness));
                    assert_eq!(run["engine"]["modelChoice"], target(chosen)["modelChoice"]);
                    assert_eq!(tool["toolInput"]["modelChoice"]["connectionId"], "new-account");
                    assert!(tool["toolInput"].get("reasoningEffort").is_none());
                    assert!(tool["toolInput"].get("nativeParameter").is_none());
                    assert_eq!(tool["toolInput"]["executionContext"]["environment"], json!({"LANG":"ro_RO.UTF-8","PROJECT_FLAG":"kept"}));
                    assert_eq!(tool["toolInput"]["executionContext"]["additionalFolderPaths"], json!(["D:/Shared","D:/Project resources","E:/Assets"]));
                }
            }
        }
    };
}

restart_case!(restart_into_codex_uses_project_access, 0);
restart_case!(restart_into_claude_uses_project_access, 1);
restart_case!(restart_into_zcode_uses_project_access, 2);
restart_case!(restart_into_gemini_uses_project_access, 3);

#[test]
fn selected_harness_wins_over_a_stale_permission_contract_on_initial_turns() {
    let cases = harnesses();
    for selected in &cases {
        for old in &cases {
            let mut input = template(selected);
            input["nativePermission"] = old.full.clone();
            let out = coordinator_input(
                input,
                &project(None, true),
                "Instructions".into(),
                None,
                "Read",
            );
            assert_eq!(
                out["nativePermission"], selected.full,
                "selected {}, old {}",
                selected.harness, old.harness
            );
        }
    }
}

#[test]
fn known_permission_contract_is_a_fallback_when_model_choice_has_no_harness() {
    for case in &harnesses() {
        for choice in [
            Value::Null,
            json!({"modelId":"legacy-model"}),
            json!({"harnessId":null}),
        ] {
            let mut input = template(case);
            input["modelChoice"] = choice.clone();
            let out = coordinator_input(
                input.clone(),
                &project(None, true),
                "Instructions".into(),
                None,
                "Read",
            );
            assert_eq!(out["nativePermission"], case.full);
            assert_eq!(out["modelChoice"], choice);
            let (_, wake) =
                payloads(&project(None, true), &input, &start(Role::Coordinator)).unwrap();
            assert_eq!(wake["toolInput"]["nativePermission"], case.full);
        }
    }
}

#[test]
fn supported_model_choice_can_fill_a_missing_permission_envelope() {
    for case in &harnesses() {
        let mut input = template(case);
        input.as_object_mut().unwrap().remove("nativePermission");
        let out = coordinator_input(
            input.clone(),
            &project(None, true),
            "Instructions".into(),
            None,
            "Read",
        );
        assert_eq!(out["nativePermission"], case.full);
        let (_, wake) = payloads(&project(None, true), &input, &start(Role::Coordinator)).unwrap();
        assert_eq!(wake["toolInput"]["nativePermission"], case.full);
    }
}

#[test]
fn unknown_selected_harness_does_not_borrow_a_known_contracts_full_mode() {
    for case in &harnesses() {
        let mut input = template(case);
        input["modelChoice"]["harnessId"] = json!("custom-acp");
        let out = coordinator_input(
            input.clone(),
            &project(None, true),
            "Instructions".into(),
            None,
            "Read",
        );
        // Its own default: no flag, never the other tool's envelope.
        assert_eq!(out["nativePermission"], Value::Null);
        let (_, wake) = payloads(&project(None, true), &input, &start(Role::Coordinator)).unwrap();
        assert_eq!(wake["toolInput"]["nativePermission"], Value::Null);
    }
}

#[test]
fn unknown_harness_retains_opaque_permission_fields_and_still_gets_approved_folders() {
    let input = json!({"modelChoice":{"harnessId":"custom-acp"},
        "nativePermission":{"contractId":"custom-acp","value":"owner-chosen","native":{"opaque":{"flag":3}},"receipt":"keep"}});
    let out = coordinator_input(
        input.clone(),
        &project(None, true),
        "Instructions".into(),
        None,
        "Read",
    );
    assert_eq!(out["nativePermission"], input["nativePermission"]);
    assert_eq!(
        out["executionContext"],
        json!({"additionalFolderPaths":["D:/Shared","D:/Project resources"],"environment":null})
    );
}

/// A tool the app sets no profile for starts on its own default (never
/// another tool's envelope); only a mode that is not one of the app's, in a
/// project without an authorized folder, is refused.
#[test]
fn unknown_or_malformed_agent_modes_fail_instead_of_inheriting_full_access() {
    for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous"), Some("invalid")] {
        let input = json!({"modelChoice":{"harnessId":"custom-acp"},"nativePermission":{"value":"full"}});
        let (_, tool) = payloads(&project(mode, true), &input, &start(Role::Agent)).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"], Value::Null, "{mode:?}");
    }
    for case in &harnesses() {
        let error = payloads(&project(Some("invalid"), false), &template(case), &start(Role::Agent)).unwrap_err();
        assert_eq!(error.code, "projects_autonomy_mode_unsupported");
    }
}

#[test]
fn malformed_execution_context_is_replaced_only_when_project_folders_are_needed() {
    for context in [Value::Null, json!("invalid"), json!([]), json!(false)] {
        let input = json!({"modelChoice":{"harnessId":"codex"},"executionContext":context});
        let out = coordinator_input(
            input,
            &project(None, true),
            "Instructions".into(),
            None,
            "Read",
        );
        assert_eq!(
            out["executionContext"],
            json!({"environment":null,"additionalFolderPaths":["D:/Shared","D:/Project resources"]})
        );
    }
}

#[test]
fn a_project_without_additional_folders_does_not_invent_execution_context() {
    let mut p = project(None, true);
    p.settings.preapproved_folder_paths.clear();
    let input = json!({"modelChoice":{"harnessId":"codex"}});
    let out = coordinator_input(input.clone(), &p, "Instructions".into(), None, "Read");
    assert!(out.get("executionContext").is_none());
    let (_, wake) = payloads(&p, &input, &start(Role::Coordinator)).unwrap();
    assert!(wake["toolInput"].get("executionContext").is_none());
    let with_environment = json!({"modelChoice":{"harnessId":"codex"},"executionContext":{"environment":{"ONLY":"retained"}}});
    let out = coordinator_input(
        with_environment.clone(),
        &p,
        "Instructions".into(),
        None,
        "Read",
    );
    assert_eq!(
        out["executionContext"],
        json!({"environment":{"ONLY":"retained"}})
    );
    let (_, wake) = payloads(&p, &with_environment, &start(Role::Coordinator)).unwrap();
    assert_eq!(
        wake["toolInput"]["executionContext"],
        json!({"environment":{"ONLY":"retained"}})
    );
}

#[test]
fn coordinator_memory_changes_model_prompt_while_display_and_model_options_survive() {
    let input = template(&harnesses()[0]);
    let out = coordinator_input(
        input.clone(),
        &project(None, true),
        "Project instructions".into(),
        Some("Project memory block"),
        "Inspect the project",
    );
    assert_eq!(out["prompt"], "Project memory block\n\nInspect the project");
    assert_eq!(out["displayPrompt"], "Owner's visible message");
    assert_eq!(out["selectedModelId"], "codex:policy-model");
    assert_eq!(out["modelChoice"], input["modelChoice"]);
    assert_eq!(out["reasoningEffort"], "high");
    assert_eq!(
        out["nativeParameter"],
        json!({"name":"service_tier","value":"fast"})
    );
    assert_eq!(
        out["nativePermission"],
        json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}})
    );
}

#[test]
fn same_harness_restart_keeps_the_new_models_options_and_account() {
    for case in &harnesses() {
        let mut p = project(Some("controlled"), true);
        let mut chosen = target(case);
        chosen["reasoningEffort"] = json!("low");
        chosen["nativeParameter"] = json!({"name":"new-option","value":"new-value"});
        p.settings.coordinator_target = Some(chosen);
        let mut input = template(case);
        apply_target(&p, &mut input);
        let (run, tool) = payloads(&p, &input, &start(Role::Coordinator)).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"], case.full, "n10-NATIV: an authorized folder runs full, whatever mode is stored");
        assert_eq!(run["engine"]["reasoningEffort"], "low");
        assert_eq!(tool["toolInput"]["reasoningEffort"], "low");
        assert_eq!(
            tool["toolInput"]["nativeParameter"],
            json!({"name":"new-option","value":"new-value"})
        );
        assert_eq!(
            tool["toolInput"]["modelChoice"]["connectionId"],
            "new-account"
        );
    }
}

#[test]
fn replay_keeps_run_and_tool_identity_but_a_new_attempt_gets_a_new_identity() {
    let p = project(None, true);
    let input = template(&harnesses()[0]);
    for role in [Role::Agent, Role::Coordinator] {
        let first = start(role);
        let (run, tool) = payloads(&p, &input, &first).unwrap();
        assert_eq!(
            payloads(&p, &input, &first).unwrap(),
            (run.clone(), tool.clone())
        );
        assert_eq!(run["admissionKey"], format!("missions:{}", first.key));
        assert_eq!(
            tool["toolCallId"],
            format!("missions_external_{}", run["serverRunId"].as_str().unwrap())
        );
        let retry = RunStart {
            key: format!("{}:retry", first.key),
            ..first
        };
        let (next, next_tool) = payloads(&p, &input, &retry).unwrap();
        assert_ne!(next["serverRunId"], run["serverRunId"]);
        assert_ne!(next_tool["toolCallId"], tool["toolCallId"]);
        assert_eq!(next["workspace"], run["workspace"]);
        assert_eq!(next_tool["toolInput"], tool["toolInput"]);
    }
}

fn waiting_agent() -> Agent {
    Agent {
        agent_id: "agent_policy".into(),
        workspace_id: "ws_policy".into(),
        conversation_id: "cwc_delegate".into(),
        title: "Verify project".into(),
        instructions: "Run checks".into(),
        state: AgentState::Waiting,
        run_id: Some("run_delegate".into()),
        worktree_path: None,
        waiting_reason: Some("approval".into()),
        last_answer: None,
        unread: true,
        restarts: 0,
        nudged_at_ms: None,
        observed_seq: 9,
        last_activity_at_ms: Some(200),
        revision: 2,
        created_at_ms: 100,
        updated_at_ms: 200,
        requirement_rev: 1,
        expected: None,
    }
}

#[test]
fn native_approval_attention_keeps_the_delegates_run_conversation_and_event_identity() {
    for (harness, method) in [
        ("codex", "item/commandExecution/requestApproval"),
        ("claude-code", "Bash"),
    ] {
        let state = json!({"runId":"run_delegate","status":"waiting_approval","pendingApprovalIds":["approval_delegate"]});
        let events = vec![
            json!({"seq":9,"kind":"approval.requested","runId":"run_delegate","payload":{
                "approvalId":"approval_delegate","scope":"command","nativeRequest":{
                    "harnessId":harness,"method":method,"commandPreview":"npm test","cwd":"C:/Work/Șantier"
                }
            }}),
        ];
        let request = codevalanche_missions::views::request_card(
            &events,
            &state,
            "C:/Work/Șantier",
            &str::to_owned,
        )
        .unwrap();
        assert_eq!(
            request.1,
            json!({"kind":"approval","runId":"run_delegate","approvalId":"approval_delegate","scope":"command",
            "command":"npm test","cwd":"C:/Work/Șantier","complete":true,"risk":"benign"})
        );
        let item = codevalanche_missions::views::attention_item(&waiting_agent(), Some(&request));
        assert_eq!(item["status"], "unresolved");
        assert_eq!(item["conversationId"], "cwc_delegate");
        assert_eq!(item["threadId"], "agent_policy");
        assert_eq!(item["requestEventRef"], "native-request:run_delegate:9");
        assert_eq!(item["request"]["approvalId"], "approval_delegate");
        assert_eq!(item["request"]["runId"], "run_delegate");
        assert_eq!(observation(true, &state, 9, None).phase, Phase::Waiting);
    }
}

#[test]
fn an_answered_delegate_approval_no_longer_produces_an_actionable_request_card() {
    let events = vec![
        json!({"seq":9,"kind":"approval.requested","runId":"run_delegate","payload":{
            "approvalId":"approval_delegate","nativeRequest":{"harnessId":"codex","method":"item/commandExecution/requestApproval","commandPreview":"npm test","cwd":"C:/Work/Șantier"}
        }}),
    ];
    for pending in [json!([]), json!(["approval_other_agent"])] {
        let state = json!({"runId":"run_delegate","pendingApprovalIds":pending});
        assert!(codevalanche_missions::views::request_card(
            &events,
            &state,
            "C:/Work/Șantier",
            &str::to_owned
        )
        .is_none());
    }
}

/// Close every handle before reopening the real SQLite file. These fixtures
/// cannot inspect or modify the installed application's profile.
fn reopened_project(p: Project) -> Project {
    use codevalanche_missions::NewProject;
    use codevalanche_store::{Store, StoreOptions};

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("policy-restart.db");
    let options = || StoreOptions {
        backup_interval: None,
        ..StoreOptions::default()
    };
    {
        let (database, _) = Store::open(&path, options()).unwrap();
        let store = MissionsStore::new(Arc::new(database));
        store
            .ensure_project(NewProject {
                workspace_id: p.workspace_id.clone(),
                tenant_id: p.tenant_id.clone(),
                owner_id: p.owner_id.clone(),
                coordinator_conversation_id: p.coordinator_conversation_id.clone(),
                model_id: p.model_id.clone(),
                settings: p.settings.clone(),
                migrated_from: p.migrated_from.clone(),
            })
            .unwrap();
        store
            .update_project("ws_policy", move |saved| {
                saved.autonomy = p.autonomy;
                saved.autonomy_revision = p.autonomy_revision;
                saved.coordinator_run_id = p.coordinator_run_id;
                Ok(())
            })
            .unwrap();
    }
    // Every handle of the first open is closed here. The file's lock can
    // still be held for a moment by a child process another test of this
    // binary is starting (between its fork and exec it shares the lock's
    // file); the reopen waits for that and is still a real one.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let database = loop {
        match Store::open(&path, options()) {
            Ok((database, _)) => break database,
            Err(codevalanche_store::StoreError::AlreadyOpen(_)) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(10))
            }
            Err(error) => panic!("reopen {}: {error}", path.display()),
        }
    };
    let store = MissionsStore::new(Arc::new(database));
    store.project("ws_policy").unwrap().unwrap()
}

macro_rules! persisted_policy_case {
    ($name:ident, $index:expr, $profiles:expr) => {
        #[test]
        fn $name() {
                let cases = harnesses();
            let chosen = &cases[$index];
            for mode in $profiles {
                let mut p = project(mode, true);
                p.settings.coordinator_target = Some(target(chosen));
                let restored = reopened_project(p);
                assert!(restored.settings.local_access);
                assert_eq!(
                    restored.settings.preapproved_folder_paths,
                    ["D:/Shared", "D:/Project resources"]
                );
                assert_eq!(
                    restored.coordinator_run_id.as_deref(),
                    Some("run_previous_coordinator")
                );
                assert_eq!(restored.autonomy_mode(), mode);
                assert_eq!(
                    restored.settings.coordinator_target.as_ref().unwrap()["modelChoice"]
                        ["harnessId"],
                    chosen.harness
                );
                assert_eq!(
                    restored.settings.coordinator_target.as_ref().unwrap()["modelChoice"]
                        ["connectionId"],
                    "new-account"
                );
                let mut input = template(&cases[0]);
                apply_target(&restored, &mut input);
                let (_, wake) = payloads(&restored, &input, &start(Role::Coordinator)).unwrap();
                assert_eq!(wake["toolInput"]["nativePermission"], coordinator_expected(chosen, mode));
                assert_eq!(
                    wake["toolInput"]["modelChoice"]["harnessId"],
                    chosen.harness
                );
                assert_eq!(
                    wake["toolInput"]["executionContext"]["additionalFolderPaths"],
                    json!(["D:/Shared", "D:/Project resources", "E:/Assets"])
                );
                // n10-NATIV: its agents too run full in their tool.
                let (_, delegated) = payloads(&restored, &input, &start(Role::Agent)).unwrap();
                assert_eq!(delegated["toolInput"]["nativePermission"], chosen.full);
                assert_eq!(delegated["toolInput"]["workspaceRoot"], "C:/Work/Șantier/.creator-worktrees/delegate");
            }
        }
    };
}

persisted_policy_case!(reopened_codex_project_keeps_coordinator_and_agent_policies_separate, 0, [None, Some("controlled"), Some("automatic"), Some("autonomous")]);
persisted_policy_case!(reopened_claude_project_keeps_coordinator_and_agent_policies_separate, 1, [None, Some("controlled"), Some("automatic"), Some("autonomous")]);
persisted_policy_case!(reopened_zcode_project_keeps_coordinator_and_agent_policies_separate, 2, [None, Some("controlled"), Some("automatic"), Some("autonomous")]);
persisted_policy_case!(reopened_gemini_project_keeps_coordinator_and_agent_policies_separate, 3, [None, Some("controlled"), Some("automatic"), Some("autonomous")]);

/// Z9-p17: other tests of this binary start processes while this one
/// reopens its own database (the full parallel run). The reopen stays a
/// real one, of the same file, after every handle of the first was closed.
#[test]
fn reopened_project_is_read_while_other_tests_start_processes() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let stop = Arc::new(AtomicBool::new(false));
    let spawners: Vec<_> = (0..4)
        .map(|_| {
            let stop = stop.clone();
            std::thread::spawn(move || {
                let exe = std::env::current_exe().unwrap();
                while !stop.load(Ordering::Relaxed) {
                    let _ = std::process::Command::new(&exe)
                        .args(["--exact", "z9_p17_no_such_test"])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status();
                }
            })
        })
        .collect();
    let reopened: Vec<_> = (0..20).map(|_| std::panic::catch_unwind(|| reopened_project(project(Some("automatic"), true)).autonomy_mode().map(str::to_owned))).collect();
    stop.store(true, Ordering::Relaxed);
    for spawner in spawners {
        spawner.join().unwrap();
    }
    for restored in reopened {
        assert_eq!(restored.expect("the reopen of a closed database succeeds").as_deref(), Some("automatic"));
    }
}

#[test]
fn reopened_chat_only_project_does_not_regain_folder_access() {
    let restored = reopened_project(project(Some("automatic"), false));
    assert!(!restored.settings.local_access);
    assert_eq!(
        restored.settings.preapproved_folder_paths,
        ["D:/Shared", "D:/Project resources"]
    );
    assert_eq!(restored.autonomy_mode(), Some("automatic"));
    let input = template(&harnesses()[0]);
    let initial = coordinator_input(
        input.clone(),
        &restored,
        "Instructions".into(),
        None,
        "Read",
    );
    assert_eq!(
        initial["nativePermission"],
        json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}})
    );
    assert_eq!(initial["executionContext"], input["executionContext"]);
    let (_, wake) = payloads(&restored, &input, &start(Role::Coordinator)).unwrap();
    assert_eq!(
        wake["toolInput"]["nativePermission"],
        json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}})
    );
    assert!(wake["toolInput"].get("executionContext").is_none());
    let (_, delegated) = payloads(&restored, &input, &start(Role::Agent)).unwrap();
    assert_eq!(
        delegated["toolInput"]["nativePermission"],
        json!({"contractId":"codex","value":":workspace","native":{"permissions":":workspace"}})
    );
    assert!(delegated["toolInput"].get("executionContext").is_none());
}

// ------------------------------------------- n10-NATIV (Maintainer, 15 Nov 2026)
// Every agent behaves exactly as in its own CLI: the mode chosen for it
// governs. The app adds no gate of its own (no approval matrix, no profile
// table refusal, no cap by the coordinator, no MCP off) and shows no card for
// one. That machinery is deleted (B1-curat), not left off.

fn profile_of(permission: &Value) -> &str {
    permission["value"].as_str().unwrap_or("")
}

/// The actors that start a process, read from the source of the hotfix test
/// `every_actor_starts_its_process_through_the_push_guard` (S3a.4).
fn actors_from_code() -> Vec<String> {
    let source = include_str!("../../../native/rust/codevalanche-agent-runtime/src/ports.rs");
    let test = &source[source.find("fn every_actor_starts_its_process_through_into_launch").expect("the hotfix test")..];
    let list = &test[test.find("for actor in [").unwrap() + "for actor in [".len()..];
    let list = &list[..list.find(']').unwrap()];
    list.split(',')
        .map(|s| s.trim().trim_matches('"').trim_end_matches(".rs").to_owned())
        .filter(|s| !s.is_empty() && s != "fn2_adapter_metadata")
        .collect()
}

/// S3a.4 kept: every actor that starts a process has an explicit row. A tool
/// without a row (or with an empty one) starts on its own default: no flag
/// from the app, never refused, no card.
#[test]
fn n10_nativ_every_actor_has_a_row_and_a_tool_without_one_runs_its_own_default() {
    let actors = actors_from_code();
    assert_eq!(actors.len(), 10, "{actors:?}");
    for actor in &actors {
        let profiled = ACTOR_PROFILES.iter().any(|row| &row.actor == actor);
        let own_default = ACTORS_WITHOUT_SELECTABLE_PROFILES.contains(&actor.as_str());
        assert!(profiled != own_default, "actor {actor} must be in exactly one list");
    }
    assert_eq!(ACTOR_PROFILES.len() + ACTORS_WITHOUT_SELECTABLE_PROFILES.len(), actors.len());
    let known = codevalanche_ai_connections::harness::ids();
    for row in ACTOR_PROFILES {
        assert!(known.iter().any(|id| id == row.harness_id), "{} is not a registered harness", row.harness_id);
    }
    for harness in ["grok-test-actor", "custom-acp"] {
        for mode in MODES {
            assert_eq!(native_decision(harness, mode), ProfileDecision { mode: Some(mode), profile: None }, "{harness} {mode}");
        }
        let input = json!({"modelChoice":{"harnessId":harness}, "__rootRef": "local:/work"});
        let (_, tool) = payloads(&project(None, true), &input, &start(Role::Agent)).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"], Value::Null, "{harness}");
    }
}

/// The dedicated project level replaces a stale tool default. A worker
/// on another harness keeps its own profile.
#[test]
fn n10_s2_09_project_grant_replaces_stale_defaults() {
    for harness in ["acp", "pi", "muse", "opencode", "deepseek-harness"] {
        let own = json!({"contractId": harness, "value": "tool-default", "native": {"opaque": true}});
        for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
            let p = project(mode, true);
            let input = json!({"modelChoice":{"harnessId":harness}, "nativePermission": own});
            let out = coordinator_input(input.clone(), &p, "Lead".into(), None, "x");
            assert_eq!(out["nativePermission"]["value"], "full", "{harness} coordinator {mode:?}");
            // An agent on Codex under that coordinator gets the project's mode.
            let mut t = input.clone();
            t["__rootRef"] = json!("local:/work");
            let t = with_agent_target(t, Some(&json!({"selectedModelId":"codex:m","modelChoice":{"harnessId":"codex"}})));
            let (_, tool) = payloads(&p, &t, &start(Role::Agent)).unwrap();
            let expected = autonomy_profile("codex", effective_agent_autonomy(&p)).unwrap();
            assert_eq!(profile_of(&tool["toolInput"]["nativePermission"]), expected, "{harness} {mode:?}");
        }
    }
}

#[test]
fn project_external_agents_and_wakes_receive_full_only_in_authorized_projects() {
    for harness in ["acp", "pi", "muse", "opencode", "deepseek-harness"] {
        let template = agent_on(harness, "codex");
        for role in [Role::Coordinator, Role::Agent] {
            let input = payloads(&project(Some("controlled"), true), &template, &start(role)).unwrap().1;
            let permission = &input["toolInput"]["nativePermission"];
            assert_eq!(permission["contractId"], harness, "{harness}, {role:?}");
            assert_eq!(permission["value"], "full");
            assert_eq!(permission["native"]["projectAccess"], "full");
            let restricted = payloads(&project(Some("controlled"), false), &template, &start(role)).unwrap().1;
            assert_ne!(restricted["toolInput"]["nativePermission"]["value"], "full");
        }
    }
}

fn agent_on(harness: &str, coordinator: &str) -> Value {
    with_agent_target(
        json!({"modelChoice": {"harnessId": coordinator}, "__rootRef": "local:/work",
            "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}}}),
        Some(&json!({"selectedModelId": format!("{harness}:m"), "modelChoice": {"harnessId": harness}})),
    )
}

/// Audit 1: whatever CLI is installed, an agent starts on its tool's profile
/// for the mode chosen; nothing lowers it or stops it from starting, and its
/// MCP servers run as in its CLI (audit 5).
#[test]
fn n10_nativ_an_agent_starts_on_its_tools_profile_for_the_mode_chosen() {
    let p = project(Some("autonomous"), true);
    for (harness, profile) in [("claude-code", "bypassPermissions"), ("codex", ":danger-full-access"), ("gemini-cli", "yolo"), ("zcode", "yolo")] {
        let d = agent_profile(&p, &agent_on(harness, "claude-code"));
        assert_eq!((d.mode, d.profile), (Some("autonomous"), Some(profile)), "{harness}");
        let (_, tool) = payloads(&p, &agent_on(harness, "claude-code"), &start(Role::Agent)).unwrap();
        assert_eq!(profile_of(&tool["toolInput"]["nativePermission"]), profile, "{harness}");
        assert_eq!(tool["toolInput"].get("mcpOff"), None, "{harness}");
    }
}

/// Dedicated project grants require an authorized folder.
#[test]
fn n10_nativ_a_tool_without_a_profile_gets_project_access_only_for_authorized_folders() {
    for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
        let p = project(mode, true);
        for harness in ["deepseek-harness", "opencode", "muse", "pi", "acp"] {
            let (_, tool) = payloads(&p, &agent_on(harness, "claude-code"), &start(Role::Agent)).unwrap_or_else(|e| panic!("{harness} {mode:?}: {e:?}"));
            assert_eq!(tool["toolInput"]["nativePermission"], json!({"contractId":harness,"value":"full","native":{"projectAccess":"full"}}), "{harness} {mode:?}");
            assert_eq!(tool["toolInput"].get("mcpOff"), None);
        }
    }
    // ZCode has no Automatic, Gemini CLI only Autonomous: their own default
    // (a project without an authorized folder runs the mode chosen).
    for (harness, mode) in [("zcode", "automatic"), ("gemini-cli", "controlled"), ("gemini-cli", "automatic")] {
        let p = project(Some(mode), false);
        assert_eq!(agent_profile(&p, &agent_on(harness, "claude-code")), ProfileDecision { mode: Some(mode), profile: None }, "{harness} {mode}");
        let (_, tool) = payloads(&p, &agent_on(harness, "claude-code"), &start(Role::Agent)).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"], Value::Null, "{harness} {mode}");
    }
    // The tool's own envelope, when the template carries one, is kept.
    let own = json!({"contractId": "pi", "value": "tool-default", "native": {"opaque": true}});
    let mut t = agent_on("pi", "pi");
    t["nativePermission"] = own.clone();
    let (_, tool) = payloads(&project(Some("automatic"), false), &t, &start(Role::Agent)).unwrap();
    assert_eq!(tool["toolInput"]["nativePermission"], own);
}

/// Audit 6: each agent runs the mode chosen for it, not the lower of its
/// own and its coordinator's.
#[test]
fn n10_nativ_an_agent_runs_its_own_mode_not_its_coordinators() {
    let p = project(Some("automatic"), false);
    assert_eq!(agent_profile(&p, &agent_on("codex", "gemini-cli")), ProfileDecision { mode: Some("automatic"), profile: Some(":workspace") });
    let (_, tool) = payloads(&p, &agent_on("codex", "gemini-cli"), &start(Role::Agent)).unwrap();
    assert_eq!(profile_of(&tool["toolInput"]["nativePermission"]), ":workspace");
}

/// Maintainer, 15 Nov 2026 ("Da, toți pe full"): in a project with an authorized
/// folder the Coordinator and every agent run full access in their tool,
/// whatever mode is stored (also unset).
#[test]
fn n10_nativ_everyone_runs_full_in_a_project_with_an_authorized_folder() {
    let full = |harness: &str| match harness {
        "claude-code" => json!({"contractId":"claude-code","value":"bypassPermissions","native":{"permissionMode":"bypassPermissions"}}),
        "codex" => json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}}),
        "zcode" => json!({"contractId":"zcode","value":"yolo","native":{"mode":"yolo"}}),
        "gemini-cli" => json!({"contractId":"gemini-cli","value":"yolo","native":{"approvalMode":"yolo"}}),
        _ => json!({"contractId":harness,"value":"full","native":{"projectAccess":"full"}}),
    };
    for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
        let p = project(mode, true);
        for lead in ["claude-code", "codex", "zcode", "gemini-cli", "pi"] {
            let coordinator = json!({"__rootRef": "local:/work", "modelChoice": {"harnessId": lead}, "nativePermission": full("claude-code")});
            let (_, tool) = payloads(&p, &coordinator, &start(Role::Coordinator)).unwrap();
            assert_eq!(tool["toolInput"]["nativePermission"], full(lead), "coordinator {lead} {mode:?}");
            for agent in ["claude-code", "codex", "zcode", "gemini-cli", "deepseek-harness", "opencode", "muse", "pi"] {
                let (_, tool) = payloads(&p, &agent_on(agent, lead), &start(Role::Agent)).unwrap_or_else(|e| panic!("{agent} under {lead} {mode:?}: {e:?}"));
                assert_eq!(tool["toolInput"]["nativePermission"], full(agent), "agent {agent} under {lead} {mode:?}");
                assert_eq!(tool["toolInput"].get("mcpOff"), None, "{agent}: its MCP servers as in its CLI (RV2b 3)");
            }
        }
    }
    // A project without an authorized folder is as before: unset is Controlled.
    let (_, tool) = payloads(&project(None, false), &agent_on("codex", "claude-code"), &start(Role::Agent)).unwrap();
    assert_eq!(profile_of(&tool["toolInput"]["nativePermission"]), ":read-only");
}

/// The models list no longer leaves out a tool the app has no profile for.
#[test]
fn n10_nativ_the_models_list_keeps_tools_without_a_profile() {
    for harness in ["pi", "deepseek-harness", "gemini-cli", "zcode", "codex"] {
        assert_eq!(inventory_modes(harness), MODES.to_vec(), "{harness}");
    }
}

/// n10-NATIV B1-curat (integrator, 15 Nov 2026): the app's own gates are
/// deleted, not left off. No code outside the tests names them any more: the
/// switch, the MCP asks and the server-name refusal, the approval matrix and
/// the profile cards, the read-only marks, MCP off, the second tier of owner
/// cards and "Pause all".
#[test]
fn n10_nativ_the_apps_own_gates_are_deleted_not_left_off() {
    let forbidden = [
        "app_gates", "ask_before_every_mcp_tool", "mcp_always_ask", "CODEX_MCP_NAME_UNSUPPORTED", "approval_matrix",
        "ProfileNotice", "CappedByCoordinator", "McpUnguarded", "NoDemonstratedProfile",
        "coordinator_notice", "unset_project_notice", "\"mcpOff\"", "NO_MCP_SERVER", "readOnlyMarkWorks", "projectToolMarks",
        "owner_marks_read_only", "load_owner_marks", "owner_marks_tool", "mark_tool_read_only", "markable_tool", "tier_two", "PcLimits", "pc_limits", "SETTING_PAUSE_ALL",
    ];
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut stack = vec![root.join("src"), root.join("../native/rust"), root.join("../domains/settings/src")];
    let mut found = Vec::new();
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                if name != "target" && name != "node_modules" && name != "tests" && !name.starts_with('.') {
                    stack.push(path);
                }
                continue;
            }
            if !name.ends_with(".rs") || name.ends_with("_tests.rs") || name == "tests.rs" {
                continue;
            }
            let Ok(code) = std::fs::read_to_string(&path) else { continue };
            let code = code.split("#[cfg(test)]").next().unwrap_or_default();
            for word in forbidden {
                if code.contains(word) {
                    found.push(format!("{}: {word}", path.to_string_lossy().replace('\\', "/")));
                }
            }
        }
    }
    assert!(found.is_empty(), "the app's own gates are still in the code: {found:#?}");
}

/// CONTRACT-rust (Maintainer's rules, the src-tauri half): in a project with an
/// authorized folder the Coordinator and every agent run full access in
/// their own tool, and no CLI version lowers or stops one (the approval
/// matrix that could is deleted, B1-curat). The guards above, under the
/// rule's name, so `cargo test n10_maintainer_rules` finds them.
#[test]
fn n10_maintainer_rules_full_in_authorized_folders() {
    n10_nativ_everyone_runs_full_in_a_project_with_an_authorized_folder();
}

/// CONTRACT-rust: no extra cards. No card for a gate the app no longer has,
/// and no extra card for selecting a project's permission level.
#[test]
fn n10_maintainer_rules_no_extra_cards() {
    n10_nativ_the_apps_own_gates_are_deleted_not_left_off();
    n10_nativ_a_tool_without_a_profile_gets_project_access_only_for_authorized_folders();
}

/// RV2b N1: without an engine, a Missions store on disk (or one not looked
/// for yet) vetoes every restart resume; only a profile that never had one
/// lets the runtime decide. With an engine, its answer decides.
#[test]
fn rv2b_n1_no_engine_over_a_missions_store_vetoes_restart_resume() {
    use super::restart_resume_vetoed as vetoed;
    assert!(vetoed(None, Some(true)), "store on disk, engine failed or off");
    assert!(vetoed(None, None), "not looked yet");
    assert!(!vetoed(None, Some(false)), "no Missions store ever");
    assert!(vetoed(Some(false), Some(true)), "engine says no");
    assert!(!vetoed(Some(true), Some(true)), "engine says yes");
}

/// 25 Dec 2026: a Coordinator on Automatic could not start an agent, nor
/// take a turn the app starts: both carried an empty model field.
#[test]
fn a_coordinator_on_automatic_starts_runs_the_runtime_admits() {
    use codevalanche_agent_runtime::provider_routes::native_default::{admit, ROUTE_UNQUALIFIED};
    for (driver, harness) in [("codex", "codex"), ("anthropic-cli", "claude-code")] {
        let choice = json!({"kind": "agent_default", "connectionId": "cvconn_0123", "driverId": driver, "harnessId": harness});
        // What the owner's own turn on Automatic leaves behind.
        let template = json!({"__rootRef": "local:/work/site", "modelChoice": choice, "reasoningEffort": null, "nativeParameter": null});
        for role in [Role::Agent, Role::Coordinator] {
            let start = RunStart { role, key: format!("missions:{harness}"), conversation_id: "cwc_x".into(), prompt: "p".into(),
                display_prompt: "p".into(), workspace_root: None, zone: Vec::new() };
            let (start_payload, tool) = payloads(&project(None, true), &template, &start).unwrap();
            let (engine, input) = (&start_payload["engine"], &tool["toolInput"]);
            assert!(admit(&input["modelChoice"], &engine["modelChoice"], input, engine, false).unwrap().is_some(), "{harness}");
            for field in ["selectedModelId", "reasoningEffort", "nativeParameter"] {
                assert!(engine.get(field).is_none() && input.get(field).is_none(), "{harness}: {field}");
            }
            // A model really named beside Automatic is still refused.
            let mut named = template.clone();
            named["selectedModelId"] = json!("codex:fixture");
            let (start_payload, tool) = payloads(&project(None, true), &named, &start).unwrap();
            let refused = admit(&choice, &choice, &tool["toolInput"], &start_payload["engine"], false).err().expect("refused");
            assert_eq!(refused.code, ROUTE_UNQUALIFIED);
        }
    }
}
