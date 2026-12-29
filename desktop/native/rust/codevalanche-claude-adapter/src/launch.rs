use serde_json::Value;
pub(crate) fn native_permission(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && *s != "codevalanche:harness-default")
}

/// Plan in chat 1.2 (Maintainer, 7 Dec 2026): newer models start with Claude Code's
/// task list tools off; this switch turns them on for every model and route,
/// so the agent's plan reaches the conversation. A value the person set wins.
pub const TASK_TOOLS_ON: (&str, &str) = ("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1");
pub fn enable_task_tools(environment: &mut std::collections::BTreeMap<String, String>) {
    if !environment.keys().any(|k| k.eq_ignore_ascii_case(TASK_TOOLS_ON.0)) {
        environment.insert(TASK_TOOLS_ON.0.into(), TASK_TOOLS_ON.1.into());
    }
}

/// Approvals and questions reach Claude Code as MCP calls, which it ends after
/// `MCP_TOOL_TIMEOUT` milliseconds. They wait for a person, so a day is given;
/// a value the person exported or wrote in Claude Code's own settings wins.
pub const MCP_CALL_WAIT: (&str, &str) = ("MCP_TOOL_TIMEOUT", "86400000");
pub fn wait_for_the_person(environment: &mut std::collections::BTreeMap<String, String>, workspace: &std::path::Path) {
    let (name, day) = MCP_CALL_WAIT;
    if environment.keys().any(|k| k.eq_ignore_ascii_case(name)) {
        return;
    }
    let folder = |key: &str| environment.get(key).map(|v| v.trim()).filter(|v| !v.is_empty()).map(std::path::PathBuf::from);
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let own = folder("CLAUDE_CONFIG_DIR").or_else(|| folder(home).map(|home| home.join(".claude")));
    let project = workspace.join(".claude");
    let files = own.map(|own| own.join("settings.json")).into_iter()
        .chain([project.join("settings.json"), project.join("settings.local.json")]);
    if !files.into_iter().any(|file| settings_set(&file, name)) {
        environment.insert(name.into(), day.into());
    }
}
/// Whether a Claude Code settings file sets `name` in its `env`. One that
/// cannot be read sets nothing: Claude Code reports it itself.
fn settings_set(file: &std::path::Path, name: &str) -> bool {
    use std::io::Read;
    const MAX_BYTES: u64 = 1024 * 1024;
    let mut bytes = Vec::new();
    let read = std::fs::File::open(file).and_then(|f| f.take(MAX_BYTES + 1).read_to_end(&mut bytes));
    if read.is_err() || bytes.len() as u64 > MAX_BYTES {
        return false;
    }
    let settings: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let value = &settings["env"][name];
    value.is_number() || value.as_str().is_some_and(|v| !v.trim().is_empty())
}

/// Builds the official CLI's argv. This does not select credentials or launch a shell.
/// Capability validation belongs to the caller; custom model and effort ids stay opaque.
pub fn build_args(input: &Value) -> Result<Vec<String>, String> {
    let s = |key: &str| input[key].as_str().unwrap_or("");
    let model = s("model");
    let bare = model.split_once(':').map(|(_, s)| s).unwrap_or(model);
    if bare.starts_with('-') || model.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("claude_model_id_invalid".into());
    }
    let mut args = vec![
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect::<Vec<_>>();
    let stream = input["streamInput"] == true;
    let voice = input["restrictedVoiceDialogue"] == true;
    if stream {
        args.extend(["--input-format".into(), "stream-json".into()]);
        if input["replayUserMessages"] == true {
            args.push("--replay-user-messages".into())
        }
    }
    // Claude Code keeps only the LAST `--settings`. Inline settings objects
    // from the extra arguments (the plugins switched off for this workspace)
    // are merged into one, so none replaces another. n10-NATIV audit V4: an
    // untrusted folder no longer switches the owner's own hooks off; its own
    // settings (and hooks) are held by `--setting-sources user` alone.
    let mut settings: Option<serde_json::Map<String, Value>> = None;
    let mut can_merge_exclusion = true;
    if !voice {
        if let Some(extra) = input["extraArgs"].as_array() {
            let extra: Vec<&str> = extra.iter().filter_map(Value::as_str).collect();
            let mut i = 0;
            while i < extra.len() {
                let inline = (extra[i] == "--settings")
                    .then(|| extra.get(i + 1))
                    .flatten()
                    .and_then(|v| serde_json::from_str::<Value>(v).ok())
                    .and_then(|v| v.as_object().cloned());
                if let Some(object) = inline {
                    settings.get_or_insert_with(Default::default).extend(object);
                    i += 2;
                } else {
                    // Never replace an external settings file or an explicit prompt policy.
                    let flag = extra[i].split('=').next().unwrap_or("");
                    if matches!(flag, "--settings" | "--system-prompt-snapshot" | "--setting-sources" | "--bare") {
                        can_merge_exclusion = false;
                    }
                    args.push(extra[i].to_owned());
                    i += 1;
                }
            }
        }
    }
    // n10 NATIV (Maintainer, 15 Nov 2026): Claude Code asks only where its own
    // permission mode asks, as in its CLI. The app adds no `ask` rule of its
    // own; the user's own settings keep theirs.
    let trusted = input["repositorySettingsTrusted"] == true && !voice;
    args.extend([
        "--setting-sources".into(),
        if trusted {
            "user,project,local"
        } else {
            "user"
        }
        .into(),
    ]);
    // 1.1.70 review #11: in a folder not trusted yet, the project's own
    // `deny`/`ask` rules still apply, as Claude Code applies them before trust;
    // nothing else of its settings (allow rules, hooks) is loaded.
    if !trusted && !voice {
        let restrictions = &input["repositoryRestrictions"];
        for key in ["deny", "ask"] {
            let rules: Vec<Value> = restrictions[key].as_array().into_iter().flatten().filter(|r| r.is_string()).cloned().collect();
            if rules.is_empty() {
                continue;
            }
            let settings = settings.get_or_insert_with(Default::default);
            let permissions = settings.entry("permissions").or_insert_with(|| Value::Object(Default::default()));
            if !permissions.is_object() {
                *permissions = Value::Object(Default::default());
            }
            let list = permissions.as_object_mut().unwrap().entry(key).or_insert_with(|| Value::Array(vec![]));
            if !list.is_array() {
                *list = Value::Array(vec![]);
            }
            let list = list.as_array_mut().unwrap();
            for rule in rules {
                if !list.contains(&rule) {
                    list.push(rule);
                }
            }
        }
    }
    if trusted && can_merge_exclusion && !s("appendSystemPrompt").is_empty()
        && !settings.as_ref().is_some_and(|s| s.contains_key("systemPromptSnapshot"))
    {
        if let Some(path) = input["appendedAgentsPath"].as_str().filter(|s| !s.is_empty()) {
            let filters = settings.get_or_insert_with(Default::default)
                .entry("claudeMdExcludes").or_insert_with(|| Value::Array(Vec::new()));
            if let Some(list) = filters.as_array_mut().filter(|list| list.iter().all(Value::is_string)) {
                if !list.iter().any(|item| item == path) {
                    list.push(Value::String(path.to_owned()));
                }
                // On --resume a saved prompt otherwise replaces even a new --append-system-prompt.
                // Excluding fresh native rules without refreshing our copy would lose the edit.
                args.extend(["--system-prompt-snapshot".into(), "off".into()]);
            }
        }
    }
    if let Some(settings) = settings {
        args.extend(["--settings".into(), Value::Object(settings).to_string()])
    }
    // n10-NATIV audit V4: the folder's `.mcp.json` is held until "trust" only
    // where the folder carries Claude configuration of its own; a folder with
    // none (`repositorySettingsFound: false`) loads the owner's own MCP
    // servers as the CLI does. A caller that does not say holds.
    let held = !trusted && input["repositorySettingsFound"] != false;
    if voice {
        args.extend(
            [
                "--tools",
                "",
                "--disallowedTools",
                "*",
                "--strict-mcp-config",
                "--mcp-config",
                "{\"mcpServers\":{}}",
                "--safe-mode",
            ]
            .into_iter()
            .map(str::to_owned),
        )
    } else if !s("mcpConfigPath").is_empty() {
        if held || s("mcpConfigMode") == "strict" {
            args.push("--strict-mcp-config".into())
        }
        args.extend(["--mcp-config".into(), s("mcpConfigPath").into()])
    } else if held {
        args.extend([
            "--strict-mcp-config".into(),
            "--mcp-config".into(),
            "{\"mcpServers\":{}}".into(),
        ])
    }
    if !model.trim().is_empty() && !bare.eq_ignore_ascii_case("codevalanche-harness-default") {
        args.extend(["--model".into(), model.into()])
    }
    if !s("appendSystemPrompt").trim().is_empty() {
        args.extend([
            "--append-system-prompt".into(),
            s("appendSystemPrompt").trim().into(),
        ])
    }
    if !voice {
        if let Some(mode) = native_permission(&input["permissionMode"]) {
            args.extend(["--permission-mode".into(), mode.into()])
        }
        if !s("permissionPromptTool").is_empty() {
            if let Some(tools) = input["preAllowedTools"]
                .as_array()
                .filter(|a| !a.is_empty())
            {
                args.push("--allowedTools".into());
                args.extend(tools.iter().filter_map(Value::as_str).map(str::to_owned))
            }
            args.extend([
                "--permission-prompt-tool".into(),
                s("permissionPromptTool").into(),
            ])
        }
    }
    if input["skipReasoningValidation"] != true && !s("reasoningEffort").is_empty() {
        args.extend(["--effort".into(), s("reasoningEffort").into()])
    }
    if !s("sessionId").is_empty() {
        if input["resume"] == true {
            args.extend(["--resume".into(), s("sessionId").into()])
        } else if input["forkFrom"].is_object() {
            let fork = &input["forkFrom"];
            if ![
                s("sessionId"),
                super::text(&fork["sessionId"]),
                super::text(&fork["resumeAtEntryId"]),
            ]
            .iter()
            .all(|s| super::uuid(s))
            {
                return Err("claude_cli_fork_identity_invalid".into());
            }
            args.extend([
                "--resume".into(),
                super::text(&fork["sessionId"]).into(),
                "--fork-session".into(),
                "--resume-session-at".into(),
                super::text(&fork["resumeAtEntryId"]).into(),
                "--session-id".into(),
                s("sessionId").into(),
            ])
        } else {
            args.extend(["--session-id".into(), s("sessionId").into()])
        }
    }
    Ok(args)
}

#[cfg(test)]
mod settings_tests {
    #[test]
    fn exact_agents_exclusion_preserves_plugins_existing_filters_and_the_coordinator() {
        use serde_json::{json, Value};
        let path = "D:/My project/AGENTS.md";
        let plugins = json!({"enabledPlugins":{"x@y":false},"claudeMdExcludes":["**/ignored.md"]});
        let window = json!({"autoCompactWindow":100000});
        let mut input = json!({
            "repositorySettingsTrusted":true, "appendedAgentsPath":path,
            "appendSystemPrompt":"Coordinator\n\n# Project instructions (AGENTS.md)\n\nproject",
            "extraArgs":["--plugin-dir","D:/plugins","--settings",plugins.to_string(),"--settings",window.to_string()]
        });
        let args = super::build_args(&input).unwrap();
        assert_eq!(args.iter().filter(|a| a.as_str() == "--settings").count(), 1);
        let at = args.iter().position(|a| a == "--settings").unwrap();
        let merged: Value = serde_json::from_str(&args[at + 1]).unwrap();
        assert_eq!(merged["claudeMdExcludes"], json!(["**/ignored.md",path]));
        assert!(args.windows(2).any(|a| a == ["--system-prompt-snapshot","off"]));
        assert_eq!(merged["enabledPlugins"], plugins["enabledPlugins"]);
        assert_eq!(merged["autoCompactWindow"], window["autoCompactWindow"]);
        assert!(args.windows(2).any(|a| a == ["--plugin-dir","D:/plugins"]));
        assert!(args.windows(2).any(|a| a == ["--setting-sources","user,project,local"]));
        assert!(args.iter().any(|a| a == input["appendSystemPrompt"].as_str().unwrap()));
        for exclusions in [json!([path]), json!(false), json!(["x", 5])] {
            input["extraArgs"] = json!(["--settings",json!({"claudeMdExcludes":exclusions}).to_string()]);
            let args = super::build_args(&input).unwrap();
            let at = args.iter().position(|a| a == "--settings").unwrap();
            let settings: Value = serde_json::from_str(&args[at + 1]).unwrap();
            assert_eq!(settings["claudeMdExcludes"], exclusions);
        }
    }

    #[test]
    fn exact_agents_exclusion_never_hides_external_settings_or_changes_untrusted_or_voice_runs() {
        use serde_json::json;
        for (trusted, voice, extra) in [
            (true, false, json!(["--settings","D:/person/settings.json"])),
            (true, false, json!(["--settings=D:/person/settings.json"])),
            (true, false, json!(["--settings","{not-json"])),
            (true, false, json!(["--system-prompt-snapshot","on"])),
            (true, false, json!(["--system-prompt-snapshot=off"])),
            (true, false, json!(["--settings",json!({"systemPromptSnapshot":"on"}).to_string()])),
            (false, false, json!([])),
            (true, true, json!([])),
        ] {
            let mut input = json!({
                "repositorySettingsTrusted":trusted, "restrictedVoiceDialogue":voice,
                "appendSystemPrompt":"existing instructions", "extraArgs":extra
            });
            let expected = super::build_args(&input).unwrap();
            input["appendedAgentsPath"] = json!("D:/My project/AGENTS.md");
            assert_eq!(super::build_args(&input).unwrap(), expected);
        }
    }

    /// 1.1.70 review #11: an untrusted folder keeps its own deny/ask rules.
    #[test]
    fn an_untrusted_folder_keeps_its_deny_and_ask_rules() {
        use serde_json::json;
        let restrictions = json!({"deny": ["Bash(rm -rf:*)"], "ask": ["Bash(git push:*)"]});
        let args = build_args(&json!({"model":"m","repositorySettingsTrusted":false,"repositoryRestrictions":restrictions})).unwrap();
        let at = args.iter().position(|a| a == "--settings").expect("settings");
        let settings: Value = serde_json::from_str(&args[at + 1]).unwrap();
        assert_eq!(settings["permissions"]["deny"], json!(["Bash(rm -rf:*)"]));
        assert_eq!(settings["permissions"]["ask"], json!(["Bash(git push:*)"]));
        assert!(args.windows(2).any(|w| w[0] == "--setting-sources" && w[1] == "user"));
        let trusted = build_args(&json!({"model":"m","repositorySettingsTrusted":true,"repositoryRestrictions":restrictions})).unwrap();
        assert!(!trusted.iter().any(|a| a == "--settings"), "trusted: the project's own files load them");
    }

    use super::build_args;
    use serde_json::{json, Value};

    fn settings(args: &[String]) -> Vec<Value> {
        args.windows(2)
            .filter(|pair| pair[0] == "--settings")
            .map(|pair| serde_json::from_str(&pair[1]).expect("inline settings JSON"))
            .collect()
    }

    /// Security audit 7 Nov 2026: Claude Code keeps only the LAST `--settings`.
    /// The plugins a person switched off for a workspace travel as an extra
    /// `--settings {"enabledPlugins":{..:false}}`, and an untrusted folder then
    /// appended `--settings {"disableAllHooks":true}`, which replaced it: the
    /// switched-off plugins loaded anyway. One merged object carries both.
    #[test]
    fn an_untrusted_folder_keeps_switched_off_plugins_and_hooks_off_in_one_settings() {
        let extra = json!(["--plugin-dir", "C:/plugins/p", "--settings", r#"{"enabledPlugins":{"p@m":false}}"#]);
        let args = build_args(&json!({"model":"m","extraArgs":extra,"repositorySettingsTrusted":false})).unwrap();
        assert_eq!(settings(&args), vec![json!({"enabledPlugins":{"p@m":false}})], "n10-NATIV V4: the owner's hooks stay on: {args:?}");
        assert!(args.windows(2).any(|pair| pair[0] == "--plugin-dir" && pair[1] == "C:/plugins/p"));
    }

    /// n10-NATIV audit V4: the app no longer writes `disableAllHooks` in an
    /// untrusted folder, so extra settings pass as given (the folder's own
    /// hooks stay held by `--setting-sources user`).
    #[test]
    fn extra_settings_pass_as_given_in_an_untrusted_folder() {
        let extra = json!(["--settings", r#"{"model":"x"}"#]);
        let args = build_args(&json!({"model":"m","extraArgs":extra,"repositorySettingsTrusted":false})).unwrap();
        assert_eq!(settings(&args), vec![json!({"model":"x"})], "{args:?}");
    }

    /// A trusted folder passes extra settings through untouched, and an
    /// untrusted run with none adds no settings (n10-NATIV V4).
    #[test]
    fn trusted_and_plain_runs_are_unchanged() {
        let extra = json!(["--settings", r#"{"enabledPlugins":{"p@m":false}}"#]);
        let args = build_args(&json!({"model":"m","extraArgs":extra,"repositorySettingsTrusted":true})).unwrap();
        assert_eq!(settings(&args), vec![json!({"enabledPlugins":{"p@m":false}})], "{args:?}");
        let args = build_args(&json!({"model":"m","repositorySettingsTrusted":false})).unwrap();
        assert_eq!(settings(&args), Vec::<Value>::new(), "{args:?}");
    }

    fn strict_mcp(args: &[String]) -> bool {
        args.iter().any(|a| a == "--strict-mcp-config")
    }

    /// n10-NATIV audit V4 (Maintainer's rule: before "trust" Claude Code runs on
    /// the owner's own settings): in a folder not trusted, only the folder's
    /// own settings are held (`--setting-sources user`); the owner's own
    /// hooks from ~/.claude stay on, as in the CLI.
    #[test]
    fn n10_nativ_v4_an_untrusted_folder_keeps_the_owners_own_hooks() {
        let args = build_args(&json!({"model":"m","repositorySettingsTrusted":false})).unwrap();
        let sources = args.windows(2).find(|w| w[0] == "--setting-sources").map(|w| w[1].clone());
        assert_eq!(sources.as_deref(), Some("user"), "the folder's own settings and hooks stay held: {args:?}");
        assert!(settings(&args).iter().all(|s| s.get("disableAllHooks").is_none()), "the owner's hooks are not switched off: {args:?}");
    }

    /// n10-NATIV audit V4: a folder that carries no Claude configuration of
    /// its own (no `.claude`, no `.mcp.json`) has nothing to hold: the
    /// owner's own MCP servers load as in the CLI, next to the app's. A
    /// folder that carries one (or a caller that does not say) keeps its
    /// `.mcp.json` held until "trust".
    #[test]
    fn n10_nativ_v4_a_folder_without_its_own_settings_keeps_the_owners_mcp_servers() {
        let plain = build_args(&json!({"model":"m","repositorySettingsTrusted":false,"repositorySettingsFound":false})).unwrap();
        assert!(!strict_mcp(&plain), "the owner's servers load: {plain:?}");
        let with_app = build_args(&json!({"model":"m","repositorySettingsTrusted":false,"repositorySettingsFound":false,"mcpConfigPath":"C:/run/mcp.json","mcpConfigMode":"additive"})).unwrap();
        assert!(!strict_mcp(&with_app) && with_app.windows(2).any(|w| w[0] == "--mcp-config" && w[1] == "C:/run/mcp.json"), "{with_app:?}");
        for held in [json!({"model":"m","repositorySettingsTrusted":false,"repositorySettingsFound":true}), json!({"model":"m","repositorySettingsTrusted":false})] {
            let args = build_args(&held).unwrap();
            assert!(strict_mcp(&args), "the folder's .mcp.json stays held until trust: {args:?}");
        }
    }

    /// n10 NATIV (Maintainer, 15 Nov 2026): Claude Code asks only where its own
    /// permission mode asks. The app adds no `ask` rule of its own, for a
    /// push, a publish, `npx` or an MCP server, in any mode; an `ask` rule
    /// the user's own settings give stays.
    #[test]
    fn n10_nativ_claude_asks_only_where_its_own_mode_asks() {
        for mode in ["bypassPermissions", "auto", "acceptEdits", "default"] {
            let args = build_args(&json!({"model":"m","permissionMode":mode,"repositorySettingsTrusted":true,
                "extraArgs":["--mcp-config", r#"{"mcpServers":{"slack":{}}}"#, "--settings", r#"{"permissions":{"ask":["Bash(rm *)"]}}"#]})).unwrap();
            let ask = settings(&args)[0]["permissions"]["ask"].clone();
            assert_eq!(ask, json!(["Bash(rm *)"]), "{mode}: the app added ask rules: {ask}");
            let plain = build_args(&json!({"model":"m","permissionMode":mode,"repositorySettingsTrusted":true})).unwrap();
            let rules = settings(&plain).first().map(|s| s["permissions"]["ask"].clone()).unwrap_or(Value::Null);
            assert!(rules.is_null() || rules == json!([]), "{mode}: {rules}");
        }
    }

}
