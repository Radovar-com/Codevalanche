//! L5e: "Automatic" end to end. A signed-in Claude account offers a row that names
//! no model (`agent_default`); a run picked on it starts the account's own CLI on
//! whatever default the CLI has (no `--model`, no `--effort`), the next turn of the
//! conversation starts the default afresh with the conversation's history handed over,
//! and a turn on an exact model after it gets that history too. Called by the one
//! end-to-end test (the runtime binds process-wide seams once), over the same
//! production owners and the same fake Claude Code CLI.
use super::*;
use std::os::unix::fs::PermissionsExt;

const PROFILE: &str = "acct_11111111";
const CONNECTION: &str = "cvconn_00000105-0000-4000-8000-000000000105";

fn private(path: &Path, mode: u32) {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// A managed Claude account of its own home, signed in with a synthetic credential and
/// a verification record (no token in it is real), as the Settings sign-in leaves one.
fn managed_claude_account(world: &World, context: &codevalanche_ai_connections::Context) -> PathBuf {
    let user = PathBuf::from(&world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]);
    let folder = user.join("claude-account-profiles");
    let home = folder.join(PROFILE);
    std::fs::create_dir_all(&home).unwrap();
    private(&folder, 0o700);
    private(&home, 0o700);
    let write = |file: PathBuf, text: &str| {
        std::fs::write(&file, text).unwrap();
        private(&file, 0o600);
    };
    write(home.join("codevalanche-connection.json"), &format!("{{\"schemaVersion\":1,\"harnessId\":\"claude-code\",\"profileId\":\"{PROFILE}\",\"configuredConnectionId\":\"{CONNECTION}\"}}\n"));
    write(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"default-subject@fixture.invalid"}}"#);
    write(home.join("settings.json"), r#"{"model":"fixture-default-model"}"#);
    let credential = home.join(".credentials.json");
    write(credential.clone(), r#"{"claudeAiOauth":{"accessToken":"fixture-not-a-token","refreshToken":"fixture-not-a-token","expiresAt":4102444800000,"scopes":["user:inference"]}}"#);
    let fingerprint = codevalanche_ai_connections::accounts::claude::fingerprint(&credential).expect("fingerprint");
    let marker = codevalanche_ai_connections::accounts::claude::marker_path(context, &home);
    std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
    std::fs::write(
        &marker,
        serde_json::to_vec(&json!({
            "version": 2,
            "authorityEpoch": null,
            "credentialPath": credential.to_str().unwrap(),
            "credentialFingerprint": fingerprint,
            "checkedAt": now_iso(),
            "state": "verified",
        }))
        .unwrap(),
    )
    .unwrap();
    home
}

/// The "Automatic" row the models feed offers for the account: the choice the composer sends.
fn automatic_row(world: &World) -> (Value, PathBuf) {
    let (connections, context) = super::super::super::agents_owners_ai::connections(&world.values).expect("FN-2 owner");
    let context = super::super::super::agents_owners_ai::explicit_homes(context).unwrap();
    let home = managed_claude_account(world, &context);
    let models = connections
        .handle(&context, &codevalanche_ai_connections::Request::new("GET", "/api/codevalanche-desktop/models", codevalanche_ai_connections::json_compat::from_host(&Value::Null)))
        .expect("models route");
    let models: Value = serde_json::from_slice(&models.body).unwrap();
    let entry = models["configuredConnectionInventory"]["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["driverId"] == "anthropic-cli" && entry["modelSelection"]["kind"] == "agent_default")
        .unwrap_or_else(|| panic!("an Automatic row is offered: {}", models["configuredConnectionInventory"]));
    assert_eq!(entry["modelSelection"]["availability"], "available", "{entry}");
    let choice = entry["modelSelection"]["choice"].clone();
    assert_eq!(choice["kind"], "agent_default", "{choice}");
    assert_eq!(choice["connectionId"], CONNECTION, "{choice}");
    assert!(choice.get("modelId").is_none(), "the row names no model: {choice}");
    (choice, home)
}

/// `start_on` for a choice that names no model: the engine and the tool input carry
/// no `selectedModelId`, as the Studio's composer sends an Automatic draft.
fn start_automatic(world: &World, choice: &Value, conversation: Option<&str>, key: &str, prompt: &str, extra: Value) -> (String, String) {
    let mut workspace = json!({"id": world.workspace, "rootRef": format!("local:{}", world.root.display())});
    if let Some(conversation) = conversation {
        workspace["conversationId"] = json!(conversation);
    }
    let started = post(
        world,
        RUNS,
        json!({"id": format!("req_{key}"), "admissionKey": key, "acceptedPrompt": prompt, "goal": prompt, "workspace": workspace,
            "engine": {"source": "manual", "modelChoice": choice}}),
    );
    assert_eq!(started.status, 200, "start: {}", started.body);
    assert_eq!(started.body["ok"], true, "start: {}", started.body);
    let run = started.body["runId"].as_str().unwrap().to_owned();
    let conversation = started.body["state"]["workspace"]["conversationId"].as_str().unwrap().to_owned();
    let mut tool_input = json!({"workspaceRoot": world.root.to_str().unwrap(), "prompt": prompt, "displayPrompt": prompt, "modelChoice": choice});
    for (k, v) in extra.as_object().into_iter().flatten() {
        tool_input[k] = v.clone();
    }
    let input = post(
        world,
        &format!("{RUNS}/{run}/input"),
        json!({"id": format!("req_tool_{key}"), "capabilityId": "external_agent.run", "providerId": "external-agent", "toolCallId": format!("tool_{key}"), "toolInput": tool_input}),
    );
    assert_eq!(input.status, 200, "input: {}", input.body);
    assert_eq!(input.body["ok"], true, "input: {}", input.body);
    (run, conversation)
}

fn read(world: &World, file: &str) -> Vec<String> {
    std::fs::read_to_string(world.fake_dir.join(file)).unwrap_or_default().lines().map(str::to_owned).collect()
}

fn run_to_end(world: &World, run: &str) -> Value {
    let streamed = post(world, &format!("{RUNS}/{run}/run/stream"), json!({}));
    assert_eq!(streamed.status, 200, "{}", streamed.body);
    settle(world, run, terminal)
}

pub(super) fn scenario(world: &World) {
    let (choice, home) = automatic_row(world);
    let home_text = home.to_str().unwrap();
    for file in ["args", "inputs", "sessions", "models", "env"] {
        let _ = std::fs::remove_file(world.fake_dir.join(file));
    }
    set_mode(world, "answer");

    // 1. Pick Automatic: the run starts the CLI on its own default, in the account's own home.
    let (first, conversation) = start_automatic(world, &choice, None, "e2e-default-first", "Say hello on your own default", json!({}));
    let finished = run_to_end(world, &first);
    assert_eq!(finished["status"], "finished", "{finished}");
    let args = read(world, "args");
    assert_eq!(args.len(), 1, "{args:?}");
    assert!(!args[0].contains("--model") && !args[0].contains("--effort"), "the CLI picks its model: {}", args[0]);
    assert!(args[0].contains("--session-id") && !args[0].contains("--resume"), "{}", args[0]);
    let launched: BTreeMap<String, String> = read(world, "env").iter().filter_map(|line| line.split_once('=')).map(|(k, v)| (k.to_owned(), v.to_owned())).collect();
    assert_eq!(launched.get("CLAUDE_CONFIG_DIR").map(String::as_str), Some(home_text), "the account's own home: {launched:?}");
    assert!(messages(world, &conversation).iter().any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer 1")));
    // The run's binding names no model; the remembered choice is the account's driver and harness.
    assert!(journal_mentions(world, &first, "agent_default"), "the journal keeps the choice it was admitted under");

    // 2. The follow-up turn: the default starts afresh (no session of its own to resume), and the
    // conversation's history is what it is handed.
    let (second, same) = start_automatic(world, &choice, Some(&conversation), "e2e-default-second", "And what did I just ask?", json!({}));
    assert_eq!(same, conversation);
    let finished = run_to_end(world, &second);
    assert_eq!(finished["status"], "finished", "{finished}");
    let args = read(world, "args");
    assert_eq!(args.len(), 2, "{args:?}");
    assert!(!args[1].contains("--model") && !args[1].contains("--resume"), "a fresh session on the default again: {}", args[1]);
    let sessions = read(world, "sessions");
    assert_eq!(sessions.len(), 2, "{sessions:?}");
    let inputs = read(world, "inputs");
    assert_eq!(inputs.len(), 2, "{inputs:?}");
    assert!(inputs[1].contains("Say hello on your own default") && inputs[1].contains("Fixture answer 1"), "the history reached the fresh session: {}", inputs[1]);

    // 3. A handoff to an exact model after the default turns: that model's session gets the history too.
    let (third, _) = start_on(world, &world.choice, Some(&conversation), "e2e-default-then-exact", "Now on an exact model", json!({}));
    let finished = run_to_end(world, &third);
    assert_eq!(finished["status"], "finished", "{finished}");
    let inputs = read(world, "inputs");
    assert_eq!(inputs.len(), 3, "{inputs:?}");
    assert!(inputs[2].contains("Say hello on your own default"), "the exact model's session got the history: {}", inputs[2]);
    assert!(read(world, "args")[2].contains("--model"), "an exact model is named on the command line");

    // 4. Automatic takes no model, effort or option the account's settings would not have picked.
    for (key, extra, code) in [
        ("e2e-default-model", json!({"selectedModelId": "claude:claude-opus-5-5"}), "native_default_route_unqualified"),
        ("e2e-default-effort", json!({"reasoningEffort": "high"}), "native_default_option_unqualified"),
    ] {
        let (refused, _) = start_automatic(world, &choice, None, key, "Not allowed", extra);
        let finished = run_to_end(world, &refused);
        assert_eq!(finished["status"], "failed", "{finished}");
        assert!(journal_mentions(world, &refused, code), "{code}: {finished}");
    }
    // A row for an account this machine does not have is not a run.
    let mut foreign = choice.clone();
    foreign["connectionId"] = json!("cvconn_00000106-0000-4000-8000-000000000106");
    let (unknown, _) = start_automatic(world, &foreign, None, "e2e-default-foreign", "Nobody's default", json!({}));
    let finished = run_to_end(world, &unknown);
    assert_eq!(finished["status"], "failed", "{finished}");
    assert!(journal_mentions(world, &unknown, "native_default_configuration_unavailable"), "{finished}");
    assert_eq!(read(world, "args").len(), 3, "no CLI was started for a refused default");
}
