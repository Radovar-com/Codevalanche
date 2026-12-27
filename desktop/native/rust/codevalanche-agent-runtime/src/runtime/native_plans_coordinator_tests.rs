use super::*;

#[test]
fn the_coordinator_gets_no_tool_that_changes_the_project() {
    assert!(coordinates_only(&json!({"coordinatorAccess": "coordinate"})));
    assert!(!coordinates_only(&json!({"prompt": "Hello"})), "an agent or a plain chat keeps its tools");
    let mut options = json!({"extraArgs": ["--add-dir", "C:/x"]});
    restrict_claude_coordinator(&mut options);
    let extra = options["extraArgs"].as_array().unwrap();
    assert_eq!(extra[2], "--disallowedTools");
    let withheld: Vec<&str> = extra[3].as_str().unwrap().split(',').collect();
    for tool in ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "PowerShell", "Agent", "Task", "Workflow", "RemoteTrigger"] {
        assert!(withheld.contains(&tool), "{tool} withheld");
    }
    for kept in ["Read", "Grep", "Glob", "WebFetch", "WebSearch", "AskUserQuestion", "mcp__missions"] {
        assert!(!withheld.iter().any(|t| t.starts_with(kept)), "{kept} kept");
    }
    let args = codevalanche_claude_adapter::build_args(&json!({"model": "m", "extraArgs": options["extraArgs"], "repositorySettingsTrusted": false})).unwrap();
    let at = args.iter().position(|a| a == "--disallowedTools").expect("reaches the CLI");
    assert!(args[at + 1].contains("Edit") && args[at + 1].contains("Bash"));
    let mut bare = json!({});
    restrict_claude_coordinator(&mut bare);
    assert_eq!(bare["extraArgs"][0], "--disallowedTools");
    let mut codex = json!({"permissions": ":danger-full-access", "approvalPolicy": "on-request"});
    restrict_codex_coordinator(&mut codex);
    assert_eq!((codex["permissions"].as_str(), codex["approvalPolicy"].as_str()), (Some(":read-only"), Some("never")));
}

#[test]
fn team_verifier_locks_thread_and_turn_without_granting_coordinator_tools() {
    let verifier = json!({"coordinatorAccess": "verify"});
    assert!(coordinator_turn(&verifier).is_none());
    for mode in [Some(":read-only"), Some(":danger-full-access"), None] {
        let mut params = json!({"permissions":":danger-full-access", "approvalPolicy":"on-request"});
        codex_access(&mut params, mode, &verifier);
        assert_eq!(params["permissions"], ":read-only");
        assert_eq!(params["approvalPolicy"], "never");
    }
    let mut regular = json!({});
    codex_access(&mut regular, Some(":workspace"), &json!({}));
    assert_eq!(regular["permissions"], ":workspace");
    assert_eq!(regular["approvalPolicy"], "on-request");
}

fn input(window: Value) -> Value {
    json!({"prompt": "Hello", "coordinatorTurn": {"instructions": "  Lead the project.  ", "compactWindowTokens": window}})
}

#[test]
fn a_coordinator_turn_needs_instructions_and_keeps_only_a_window_the_clis_accept() {
    let turn = coordinator_turn(&input(json!(200_000))).expect("instructions make a coordinator turn");
    assert_eq!(turn.instructions, "Lead the project.");
    assert_eq!(turn.compact_window_tokens, Some(200_000));
    assert_eq!(coordinator_turn(&input(json!(50_000))).unwrap().compact_window_tokens, None);
    assert_eq!(coordinator_turn(&input(json!(2_000_000))).unwrap().compact_window_tokens, None);
    assert_eq!(coordinator_turn(&input(Value::Null)).unwrap().compact_window_tokens, None);
    assert!(coordinator_turn(&json!({"prompt": "Hello"})).is_none(), "an ordinary turn is untouched");
    assert!(coordinator_turn(&json!({"coordinatorTurn": {"instructions": "   "}})).is_none());
}

#[test]
fn claude_gets_the_playbook_as_system_prompt_and_the_compact_window_as_inline_settings() {
    let turn = coordinator_turn(&input(json!(200_000))).unwrap();
    let mut options = json!({"model": "opus", "extraArgs": ["--verbose"]});
    apply_coordinator_to_claude(&mut options, &turn);
    assert_eq!(options["appendSystemPrompt"], "Lead the project.");
    assert_eq!(options["extraArgs"], json!(["--verbose", "--settings", "{\"autoCompactWindow\":200000}"]));
    let mut bare = json!({"model": "opus"});
    apply_coordinator_to_claude(&mut bare, &turn);
    assert_eq!(bare["extraArgs"], json!(["--settings", "{\"autoCompactWindow\":200000}"]));
    let mut no_window = json!({"extraArgs": []});
    apply_coordinator_to_claude(&mut no_window, &coordinator_turn(&input(Value::Null)).unwrap());
    assert_eq!(no_window["extraArgs"], json!([]), "no window, no settings");
}

#[test]
fn a_codex_coordinator_gets_a_compaction_limit_under_the_window_and_no_sub_agents() {
    let turn = coordinator_turn(&input(json!(200_000))).unwrap();
    let mut parameters = json!({"threadId": "t1", "config": {"model_reasoning_effort": "high"}});
    apply_coordinator_to_codex(&mut parameters, &turn);
    assert!(parameters.get("developerInstructions").is_none(), "the playbook goes with the turn");
    assert_eq!(parameters["config"]["model_reasoning_effort"], "high", "the person's own config stays");
    assert_eq!(parameters["config"]["features.multi_agent"], false, "probe S5, 1.1.46: asked to delegate, Codex used its own spawn_agent and the mission had no task");
    let limit = parameters["config"]["model_auto_compact_token_limit"].as_u64().unwrap();
    assert_eq!(limit, crate::provider_routes::codex_home::auto_compact_token_limit(200_000));
    assert!(limit < 200_000 && limit >= 100_000);
    let mut bare = json!({"threadId": "t1"});
    apply_coordinator_to_codex(&mut bare, &turn);
    assert!(bare["config"]["model_auto_compact_token_limit"].is_u64() && bare["config"]["features.multi_agent"] == false);
}

fn acp(agent_id: &str) -> TransportFacts {
    TransportFacts::AcpConnection(Box::new(AcpConnectionFacts {
        admitted: crate::acp_connections::admission::Admitted {
            connection_id: "c".into(), agent_id: agent_id.into(), revision: 1, user_data: "u".into(),
            command: "agy".into(), args: vec![], held: vec![], environment: Default::default(), cwd: "w".into(),
            grok_own_key: false, credential_provider_id: None, authenticated_method_id: None, probe_auth_methods: vec![], probe_accepts_images: false,
            model_id: None, effort: None, mode_id: None, cursor: false, session: None,
        },
        client_version: "1".into(),
        plugin_servers: json!({}),
    }))
}

#[test]
fn the_side_chat_note_is_taken_off_and_the_persons_words_stay() {
    let note = super::super::native_preparers::side_chat_note(Some("Main"));
    let prompt = format!("{note}

Fix the header");
    assert_eq!(super::super::native_preparers::without_side_chat_note(&prompt), "Fix the header");
    assert_eq!(super::super::native_preparers::without_side_chat_note("Fix the header"), "Fix the header");
    assert_eq!(super::super::native_preparers::without_side_chat_note("[Codevalanche note: this is a side chat (\"btw\") cut"), "[Codevalanche note: this is a side chat (\"btw\") cut");
}

/// 23 Nov 2026: a coordinator turn is refused on Antigravity (switch on); other ACP agents keep it.
#[test]
fn antigravity_is_recognised_for_the_coordinator_refusal() {
    let strict = codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_CONSUMER_TOS_STRICT;
    assert_eq!(antigravity_restricted(&acp("dedicated:antigravity")), strict);
    assert!(!antigravity_restricted(&acp("dedicated:kimi-code")));
}

#[test]
fn a_harness_without_system_instructions_gets_the_playbook_before_the_message() {
    let text = coordinator_instructions_in_message("Lead the project.", "Hello");
    assert!(text.starts_with("Lead the project.\n"));
    assert!(text.ends_with("[End of coordinator instructions. The message follows.]\n\nHello"));
}

#[test]
fn claude_receives_each_workspaces_own_agents_md_without_losing_coordinator_instructions() {
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    std::fs::write(dir_a.path().join("AGENTS.md"), "End every final answer with the line ledger-ok-7QA.\n").unwrap();
    std::fs::write(dir_b.path().join("AGENTS.md"), "End every final answer with the line ledger-ok-K2M.\n").unwrap();

    // 1. Plain chat / worker in Project A gets Project A's AGENTS.md (and never Project B's).
    let mut plain_a = json!({"model": "opus", "repositorySettingsTrusted": false});
    apply_workspace_agents_md_to_claude(&mut plain_a, dir_a.path().to_str().unwrap());
    let args_a = codevalanche_claude_adapter::build_args(&plain_a).unwrap();
    let at_a = args_a.iter().position(|a| a == "--append-system-prompt").expect("AGENTS.md reaches Claude CLI");
    assert!(args_a[at_a + 1].contains("ledger-ok-7QA"));
    assert!(!args_a[at_a + 1].contains("ledger-ok-K2M"));
    // Untrusted trust boundary stays intact (`--setting-sources user`).
    let src_at = args_a.iter().position(|a| a == "--setting-sources").unwrap();
    assert_eq!(args_a[src_at + 1], "user");

    // 2. Project B gets only Project B's AGENTS.md.
    let mut plain_b = json!({"model": "opus", "repositorySettingsTrusted": false});
    apply_workspace_agents_md_to_claude(&mut plain_b, dir_b.path().to_str().unwrap());
    let prompt_b = plain_b["appendSystemPrompt"].as_str().unwrap();
    assert!(prompt_b.contains("ledger-ok-K2M") && !prompt_b.contains("ledger-ok-7QA"));

    // 3. Coordinator turn keeps BOTH Coordinator instructions and Project A's AGENTS.md.
    let turn = coordinator_turn(&input(json!(200_000))).unwrap();
    let mut coord = json!({"model": "opus"});
    apply_coordinator_to_claude(&mut coord, &turn);
    apply_workspace_agents_md_to_claude(&mut coord, dir_a.path().to_str().unwrap());
    let coord_prompt = coord["appendSystemPrompt"].as_str().unwrap();
    assert!(coord_prompt.starts_with("Lead the project."));
    assert!(coord_prompt.contains("ledger-ok-7QA"));

    // 4. Missing AGENTS.md leaves appendSystemPrompt untouched.
    let empty_dir = tempfile::tempdir().unwrap();
    let mut empty = json!({"model": "opus"});
    apply_workspace_agents_md_to_claude(&mut empty, empty_dir.path().to_str().unwrap());
    assert!(empty.get("appendSystemPrompt").is_none());
}

#[test]
fn exact_agents_filters_are_literal_drive_paths_only() {
    assert_eq!(agents_literal_path(r"\\?\D:\Proiect nou\AGENTS.md").unwrap(), "D:/Proiect nou/AGENTS.md");
    for path in [
        r"\\server\share\AGENTS.md", r"C:relative\AGENTS.md", r"\\?\UNC\server\AGENTS.md",
        "D:/a/../AGENTS.md", "D:/a./AGENTS.md", "D:/a /AGENTS.md", "D:/a[1]/AGENTS.md",
        "D:/a*b/AGENTS.md", "D:/{a,b}/AGENTS.md", "D:/!(a)/AGENTS.md", "D:/a?/AGENTS.md",
    ] {
        assert!(agents_literal_path(path).is_none(), "{path}");
    }
}

#[cfg(windows)]
#[test]
fn exact_agents_filters_require_a_complete_plain_document_and_keep_the_current_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("AGENTS.md");
    for (bytes, appended, eligible) in [
        (vec![b'x'; MAX_WORKSPACE_AGENTS_MD_BYTES], true, true),
        (vec![b'x'; MAX_WORKSPACE_AGENTS_MD_BYTES + 1], false, false),
        (b"follow @extra.md".to_vec(), true, false),
        (vec![b'x', 0xff], true, false),
        (b"\n \r\n".to_vec(), false, false),
    ] {
        std::fs::write(&file, bytes).unwrap();
        let mut options = json!({"repositorySettingsTrusted":true,"appendSystemPrompt":"Coordinator"});
        let literal = apply_workspace_agents_md_to_claude(&mut options, dir.path());
        assert_eq!(literal.is_some(), eligible);
        let prompt = options["appendSystemPrompt"].as_str().unwrap();
        assert!(prompt.starts_with("Coordinator"));
        assert_eq!(prompt.contains("# Project instructions"), appended);
    }
    std::fs::write(&file, "plain").unwrap();
    let mut untrusted = json!({"repositorySettingsTrusted":false});
    assert!(apply_workspace_agents_md_to_claude(&mut untrusted, dir.path()).is_none());
    assert!(untrusted["appendSystemPrompt"].as_str().unwrap().ends_with("plain"));
    let mut voice = json!({"restrictedVoiceDialogue":true,"repositorySettingsTrusted":true,"appendSystemPrompt":"voice"});
    assert!(apply_workspace_agents_md_to_claude(&mut voice, dir.path()).is_none());
    assert_eq!(voice["appendSystemPrompt"], "voice");
}

#[test]
fn oversized_workspace_instructions_leave_the_existing_claude_prompt_intact() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("AGENTS.md");
    let instructions = "sentinel".repeat(4097);
    std::fs::write(&path, instructions).unwrap();
    let mut options = json!({"appendSystemPrompt": "Existing coordinator instructions."});

    apply_workspace_agents_md_to_claude(&mut options, dir.path());

    assert_eq!(options["appendSystemPrompt"], "Existing coordinator instructions.");
}
