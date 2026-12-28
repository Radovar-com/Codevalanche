use super::*;

#[test]
fn a_long_text_part_is_spilled_and_a_short_one_kept() {
    let dir = tempfile::tempdir().unwrap();
    let long = format!("{}é{}", "a".repeat(9_000), "😀".repeat(3_000));
    let result = json!({"success":true,"contentItems":[{"type":"inputText","text":"short"},{"type":"inputText","text":long},{"type":"inputImage","imageUrl":"x"}]});
    let out = spill_in(result, dir.path(), Some(dir.path()), 10_000, "browser", "browser_snapshot", "run-1");
    assert_eq!(out["contentItems"][0]["text"], "short");
    assert_eq!(out["contentItems"][2]["imageUrl"], "x");
    let text = out["contentItems"][1]["text"].as_str().unwrap();
    // 9 001 + 6 000 UTF-16 units; head 8 000, tail 4 000 (2 000 whole emoji).
    assert!(text.starts_with(&"a".repeat(8_000)));
    assert!(text.contains("The full result is 15001 characters (21002 bytes); the first 8000 and the last 4000 characters are shown here and 3001 characters in between are omitted."));
    assert!(text.ends_with(&"😀".repeat(2_000)));
    let saved = std::fs::read_dir(dir.path()).unwrap().next().unwrap().unwrap().path();
    assert!(saved.file_name().unwrap().to_string_lossy().starts_with("browser_snapshot-"));
    assert_eq!(std::fs::read_to_string(saved).unwrap(), long);
}

#[test]
fn a_cut_never_splits_a_surrogate_pair() {
    let text = format!("{}😀{}", "a".repeat(7_999), "b".repeat(5_000));
    let units: Vec<u16> = text.encode_utf16().collect();
    let preview = spill_preview(&units, &text, "/p");
    assert!(preview.starts_with(&format!("{}\n", "a".repeat(7_999))));
    assert!(preview.contains("the first 7999 and the last 4000"));
}

#[test]
fn an_unowned_tool_and_the_bridges_unknown_kinds_refuse_with_the_incumbents_codes() {
    let scope = RunScope {
        tenant_id: "t".into(),
        actor_id: "a".into(),
        workspace_id: "ws-tools-none".into(),
        workspace_root: std::env::temp_dir(),
        conversation_id: "c".into(),
    };
    let handler = mcp_handler(ToolEnv::default(), None, scope, "run-1".into(), Offer::default(), None);
    let call = |kind: &str| handler(json!({"kind":kind,"tool":"x","arguments":{}}), Cancellation::default()).unwrap_err();
    assert_eq!(call("browser"), "embedded_browser_tool_unavailable");
    assert_eq!(call("preview"), "preview_tool_unavailable");
    assert_eq!(call("computer_use"), "claude_computer_use_tool_unavailable");
    assert_eq!(call("peer"), "peer_tool_unavailable");
    assert_eq!(call("wake"), "wake_tool_unavailable");
    assert_eq!(call("nope"), "claude_permission_bridge_tool_unknown");
}

#[test]
fn the_summaries_are_the_catalogs_for_every_tool_it_shortens() {
    for (name, summary) in catalog()["summaries"].as_object().unwrap() {
        let tool = ["computer", "browser", "peer", "preview", "android", "wake", "supabase"]
            .iter()
            .flat_map(|g| catalog()[*g].as_array().unwrap())
            .find(|t| t["name"] == name.as_str())
            .unwrap();
        assert_eq!(summarize(text(&tool["description"])), summary.as_str().unwrap(), "{name}");
    }
}

/// L4b: the Supabase tools lead the Codex offer, disclosed with the rest
/// (recorded in
/// tests/fixtures/fn3-agent-runtime/tools/offer-supabase-node.json).

#[test]
fn a_supabase_call_without_a_composed_owner_is_refused_as_the_incumbent_without_its_runner() {
    let scope = RunScope {
        tenant_id: "t".into(),
        actor_id: "a".into(),
        workspace_id: "ws-tools-supabase".into(),
        workspace_root: std::env::temp_dir(),
        conversation_id: "c".into(),
    };
    let handler = mcp_handler(ToolEnv::default(), None, scope, "run-1".into(), Offer::default(), None);
    let call = |tool: &str| handler(json!({"kind":"supabase","tool":tool,"arguments":{}}), Cancellation::default()).unwrap_err();
    assert_eq!(call("supabase_query"), "supabase_tool_unavailable");
    assert_eq!(call("supabase_drop_everything"), "claude_permission_bridge_tool_unknown");
}

#[test]
fn the_automation_read_tools_are_offered_only_while_the_shell_owns_automations() {
    const NAMES: [&str; 3] = ["codevalanche_list_automations", "codevalanche_read_automation", "codevalanche_list_automation_runs"];
    let names = |tools: &[Value]| -> Vec<String> { tools.iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect() };
    // Not owned: nothing of them, whatever else is offered (Node's offer, byte for byte, is pinned above).
    assert!(!Offer::default().automation);
    assert!(Offer::default().is_empty());
    let none = names(&codex_dynamic_tools(Offer { wake: Some(true), ..Offer::default() }, false));
    assert!(NAMES.iter().all(|n| !none.contains(&(*n).to_owned())), "{none:?}");
    // Owned: the three reads, read-only, and no write verb (the policy gives it no bridge group).
    let offer = Offer { automation: true, ..Offer::default() };
    assert!(!offer.is_empty());
    let tools = codex_dynamic_tools(offer, false);
    assert_eq!(names(&tools), NAMES);
    assert!(tools.iter().all(|t| t["inputSchema"]["additionalProperties"] == false));
    assert!(!names(&tools).iter().any(|n| n.contains("set_automation_enabled")));
    // Claude's bridge switches it on; Gemini's provider is never handed it.
    let env = ToolEnv::default();
    let flags = |harness: Harness| bridge_flags(&env, harness.narrow(offer), harness, RunOptions::new(std::env::temp_dir(), PathBuf::from("/bridge"), "run_x")).flags;
    assert_eq!(flags(Harness::Claude)["CODEVALANCHE_AUTOMATION_TOOLS_ENABLED"], "1");
    assert!(!flags(Harness::Gemini).contains_key("CODEVALANCHE_AUTOMATION_TOOLS_ENABLED"));
    assert!(Harness::Gemini.narrow(offer).is_empty());
    // The bridge's handler answers it only when offered.
    let scope = RunScope { tenant_id: "t".into(), actor_id: "a".into(), workspace_id: "ws".into(), workspace_root: std::env::temp_dir(), conversation_id: "c".into() };
    let ask = json!({"kind":"automation","tool":"codevalanche_list_automations","arguments":{}});
    let unoffered = mcp_handler(env.clone(), None, scope.clone(), "run_x".into(), Offer::default(), None);
    assert_eq!(unoffered(ask.clone(), Cancellation::default()).unwrap_err(), "automation_tool_unavailable");
    // Offered but with no composed runtime behind it (no project to read): unavailable, not a guess.
    let offered = mcp_handler(env, None, scope, "run_x".into(), offer, None);
    assert_eq!(offered(ask, Cancellation::default()).unwrap_err(), "automation_tool_unavailable");
}

#[test]
fn the_coordinator_is_offered_no_peer_messages_and_no_wake_ups() {
    let full = Offer { peer: true, wake: Some(true), missions: true, browser: Some(true), automation: true, ..Offer::default() };
    let coordinator = full.for_coordinator();
    assert!(!coordinator.peer);
    assert_eq!(coordinator.wake, None);
    assert!(coordinator.missions, "its own Missions tools stay");
    let names = |offer: Offer| -> Vec<String> { offered_mcp(offer).iter().filter_map(|tool| tool["name"].as_str().map(str::to_owned)).collect() };
    let peer_and_wake: Vec<String> = names(Offer { peer: true, wake: Some(true), ..Offer::default() });
    assert!(!peer_and_wake.is_empty(), "the peer and wake families have tools to strip");
    let kept = names(coordinator);
    assert!(peer_and_wake.iter().all(|name| !kept.contains(name)), "{kept:?}");
}

#[test]
fn only_a_coordinator_on_the_local_engine_starts_with_its_working_tools() {
    let choice = |driver: &str| ModelChoice {
        connection_id: "c".into(), driver_id: driver.into(), model_id: "m".into(), harness_id: CLAUDE_HARNESS.into(),
    };
    let coordinator = Offer { missions: true, ..Offer::default() };
    let first = |offer: Offer, driver: &str| progressive::missions_first(offer, &choice(driver), RunOptions::new(std::env::temp_dir(), PathBuf::from("/bridge"), "run_x"))
        .flags.contains_key("CODEVALANCHE_MISSIONS_FIRST_ENABLED");
    assert!(first(coordinator, "creator-local"));
    assert!(!first(coordinator, "anthropic-cli"));
    assert!(!first(Offer::default(), "creator-local"));
}

#[test]
fn codex_lazy_tools_belong_only_to_the_coordinator() {
    let agent = Offer { browser: Some(true), wake: Some(true), ..Offer::default() };
    let coordinator = Offer { missions: true, ..agent }.for_coordinator();
    for native in [false, true] {
        for progressive in [false, true] {
            assert_eq!(codex_run_tools(agent, progressive, native), codex_dynamic_tools(agent, progressive));
            let offered = codex_run_tools(coordinator, progressive, native);
            assert!(offered.iter().any(|tool| tool["name"] == discovery::DISCOVER));
            assert!(offered.iter().any(|tool| tool["name"] == discovery::INVOKE));
            assert_eq!(offered.iter().any(|tool| tool["type"] == "namespace"), native);
            assert!(offered.iter().all(|tool| tool["name"] != "missions_start_agents"));
        }
    }
}

/// Owner, 10 Nov 2026 ("aleg varianta 2"): the Coordinator starts light. On
/// 9 Nov its session carried 41 of the app's tools and needed 12; every turn
/// and every wake paid for the other 29.
#[test]
fn the_coordinator_starts_light_with_its_missions_tools_only_and_an_agent_keeps_every_tool() {
    let everything = Offer { browser: Some(true), user_browser: None, preview: Some(true), peer: true, wake: Some(true), supabase: true, computer: true, automation: true, missions: true, android: true, pages: true, reactions: true, suggest_tasks: true };
    let coordinator = everything.for_coordinator();
    assert_eq!(coordinator, Offer { missions: true, ..Offer::default() });
    let names = |offer: Offer| -> Vec<String> { offered_mcp(offer).iter().filter_map(|tool| tool["name"].as_str().map(str::to_owned)).collect() };
    let kept = names(coordinator);
    assert_eq!(kept.len(), codevalanche_missions::tools::NAMES.len(), "{kept:?}");
    assert!(kept.iter().all(|name| name.starts_with("missions_")), "{kept:?}");
    // An agent's offer is not narrowed: the work that needs a browser, a preview, the computer or a device is its.
    let agent = names(Offer { missions: false, ..everything });
    assert!(agent.len() > 25 && agent.iter().any(|name| name.starts_with("browser_")), "{agent:?}");
    assert!(!agent.iter().any(|name| name.starts_with("missions_")));
    // A conversation that is no coordinator keeps what it had.
    assert!(!Offer::default().for_coordinator().missions);
}


/// Owner incident 12 Nov 2026 ("Fonctionnaient"): inside a Codex script the
/// screenshot came back as one string ending with the picture's data URL; the
/// agent saw the page only on its fourth capture. Every Codex tool that can
/// answer with a picture says how to open it, shortened listing or not.
#[test]
fn a_codex_tool_that_answers_with_a_picture_says_how_to_open_it_in_a_script() {
    use super::super::agents_tools_browser::CODEX_PICTURE_IN_SCRIPT;
    let offer = Offer { browser: Some(true), computer: true, android: true, ..Offer::default() };
    for progressive in [false, true] {
        let tools = codex_dynamic_tools(offer, progressive);
        let description = |name: &str| tools.iter().find(|t| t["name"] == name).map(|t| t["description"].as_str().unwrap().to_owned());
        for name in ["browser_screenshot", "computer_observe", "computer_click", "android_device"] {
            let text = description(name).unwrap_or_else(|| panic!("{name} offered"));
            assert!(text.ends_with(CODEX_PICTURE_IN_SCRIPT), "{name} ({progressive}): {text}");
            assert_eq!(text.matches(CODEX_PICTURE_IN_SCRIPT).count(), 1, "{name}: said once");
        }
        for name in ["browser_snapshot", "browser_open", "browser_list_tabs"] {
            assert!(!description(name).unwrap().contains(CODEX_PICTURE_IN_SCRIPT), "{name} answers with words only");
        }
    }
    // The shortened listing keeps the sentence too: its guide is not needed to open a picture.
    assert!(summarize(CODEX_PICTURE_IN_SCRIPT).contains("never print"), "states a rule, so a summary keeps it");
}

/// n10 S3 (K7.5): on the real catalog, every name Claude may call without
/// asking is read-only (not destructive, not open world), or a Computer Use
/// tool, whose every target app passes the app's own labelled question.
#[test]
fn n10_s3_11_pre_allowed_only_read_tools() {
    use codevalanche_agent_runtime::runtime::tool_approvals::{tool_label, ToolLabel};
    let read_only = |tool: &Value| {
        let a = &tool["annotations"];
        a["readOnlyHint"] == true && a["destructiveHint"] == false && a["openWorldHint"] == false
    };
    let names = pre_allowed_names(true, true, true);
    assert!(names.iter().any(|n| n.ends_with(GUIDE)), "{names:?}");
    for name in &names {
        let tool = name.strip_prefix("mcp__codevalanche_permission__").unwrap_or_else(|| panic!("{name}: not a Codevalanche tool"));
        if tool == GUIDE {
            assert!(read_only(&catalog()["guide"]), "the guide is labelled read");
            continue;
        }
        if tool == reactions::TOOL {
            let definition = &catalog()["reactions"][0];
            assert!(definition["annotations"]["destructiveHint"] == false && definition["annotations"]["openWorldHint"] == false);
            assert!(definition["inputSchema"]["additionalProperties"] == false && definition["inputSchema"]["properties"]["emoji"]["enum"].is_array(), "no free text");
            continue;
        }
        let (family, definition) = catalog()
            .as_object()
            .unwrap()
            .iter()
            .find_map(|(family, tools)| {
                tools.as_array()?.iter().find(|t| t["name"] == tool).map(|t| (family.as_str(), t))
            })
            .unwrap_or_else(|| panic!("{name}: not in the catalog"));
        assert!(family == "computer" || read_only(definition), "{name} ({family}) is pre-allowed but not read-only");
    }
    // The Computer Use questions that stand behind those names keep their labels.
    for application in ["Windows Terminal", "Microsoft Edge", ""] {
        let question = json!({"method": computer::APP_METHOD, "computerUse": {"application": application}});
        assert_eq!(tool_label(&question), ToolLabel::WriteExternal, "{application:?}");
    }
    assert_eq!(tool_label(&json!({"method": computer::RISKY_METHOD})), ToolLabel::WriteExternal);
}

#[test]
fn account_search_only_changes_loading_and_keeps_each_filtered_schema() {
    let model = "gpt-6.3-astra";
    let cli = Some("0.177.3");
    let full = Offer {
        pages: true, browser: Some(true), user_browser: None, computer: true, automation: true, wake: Some(true),
        preview: Some(true), android: true, peer: true, supabase: true, missions: false, reactions: true, suggest_tasks: true,
    };
    for offer in [full, Offer { browser: Some(false), preview: Some(false), wake: Some(false), ..full },
        Offer::default(), Offer { pages: true, ..Offer::default() }]
    {
        let old = codex_run_tools(offer, false, true);
        let packed = account_offer(offer, true, true, model, cli);
        let portable = codex_run_tools(offer, true, true);
        for function in portable.iter().filter(|t| t["name"] != GUIDE) {
            assert!(old.iter().any(|t| t["name"] == function["name"] && t["inputSchema"] == function["inputSchema"]));
        }
        assert!(!packed.iter().any(|t| t["name"] == GUIDE));
        let mut unpacked = std::collections::BTreeMap::new();
        for entry in &packed {
            if entry["type"] == "function" {
                assert_eq!(entry["deferLoading"], false);
                assert!(unpacked.insert(text(&entry["name"]), entry.clone()).is_none());
                continue;
            }
            assert_eq!(entry["type"], "namespace");
            let children = entry["tools"].as_array().unwrap();
            assert!(!children.is_empty());
            for child in children {
                let name = text(&child["name"]);
                assert_eq!(child["deferLoading"], true);
                let call = json!({"namespace":entry["name"],"tool":name,"arguments":{}});
                assert!(progressive::valid_call(&call, || offer));
                assert!(!progressive::valid_call(&call, Offer::default));
                let mut eager = child.clone();
                eager["deferLoading"] = json!(false);
                assert!(unpacked.insert(name, eager).is_none());
            }
        }
        assert_eq!(unpacked.len(), old.len());
        for tool in &old {
            assert_eq!(&unpacked[text(&tool["name"])], tool);
        }
        if offer.pages {
            assert!(packed.iter().any(|e| e["name"] == "codevalanche_page_list"));
            assert!(packed.iter().any(|e| e["name"] == "studio_pages"));
        }
        for (m, version, enabled) in [(model, None, true), ("other", cli, true), (model, cli, false), (model, Some("0.156.1"), true)] {
            assert_eq!(account_offer(offer, true, enabled, m, version), portable);
            assert_eq!(account_offer(offer, false, enabled, m, version), old);
        }
    }
    let missions = codex_run_tools(full.for_coordinator(), true, true);
    assert_eq!(account_offer(full.for_coordinator(), true, true, model, cli), missions);
    let status = "preview_status";
    let legacy = json!({"namespace":"studio_preview","tool":status,"arguments":{"includeLog":false}});
    for offer in [full, Offer { preview: Some(false), ..full }, Offer::default()] {
        let expected = offered_mcp(offer).iter().any(|t| t["name"] == status);
        let catalog = account_offer(offer, true, true, model, cli);
        assert_eq!(catalog.iter().any(|t| t["name"] == status && t["deferLoading"] == false), expected);
        assert_eq!(progressive::valid_call(&legacy, || offer), expected);
    }
    let no_images = Offer { browser: Some(false), ..full };
    let mut call = json!({"namespace":"studio_browser","tool":"browser_screenshot","arguments":{}});
    assert!(progressive::valid_call(&call, || full));
    assert!(!progressive::valid_call(&call, || no_images));
    call["namespace"] = json!("studio_pages");
    assert!(!progressive::valid_call(&call, || full));
    call["namespace"] = json!("studio_browser");
    call["arguments"] = Value::Null;
    assert!(!progressive::valid_call(&call, || full));
}

/// Which of the app's tools a Gemini run is handed, against the removed TypeScript's recorded answers. A switch the
/// recording wrote as "0" is simply absent today; both read as off.
#[test]
fn gemini_is_handed_the_recorded_tools() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/gemini-bridge-offer-node.json")).unwrap();
    let env = ToolEnv::default();
    for case in fixture["cases"].as_array().unwrap() {
        let all = Offer {
            peer: case["peer"] == true, wake: case["wake"].as_bool(), browser: Some(true), preview: Some(true),
            supabase: true, computer: true, android: true, automation: true, ..Offer::default()
        };
        let offer = Harness::Gemini.narrow(all);
        assert_eq!(json!(!offer.is_empty()), case["bridged"], "{case}");
        let flags = bridge_flags(&env, offer, Harness::Gemini, RunOptions::new(std::env::temp_dir(), PathBuf::from("/bridge"), "run_x")).flags;
        let on = |flags: Vec<(&str, &str)>| flags.into_iter().filter(|(_, on)| *on == "1").map(|(name, _)| name.to_owned()).collect::<std::collections::BTreeSet<_>>();
        let recorded = case["flags"].as_object().unwrap().iter().map(|(name, on)| (name.as_str(), on.as_str().unwrap())).collect();
        assert_eq!(on(flags.iter().map(|(name, on)| (name.as_str(), on.as_str())).collect()), on(recorded), "{case}");
    }
}
