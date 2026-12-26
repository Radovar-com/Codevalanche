//! L5e: "Automatic" end to end. A signed-in Claude account offers a row that names
//! no model (`agent_default`); a run picked on it starts the account's own CLI on
//! whatever default the CLI has (no `--model`, no `--effort`), the next turn of the
//! conversation continues that session on the default the CLI has by then, and a turn on an exact model after it gets that history too. Called by the one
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
fn managed_claude_account(world: &World, context: &codevalanche_ai_connections::Context) -> (PathBuf, PathBuf) {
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
    (home, marker)
}

/// The "Automatic" row the models feed offers for the account: the choice the composer sends.
fn automatic_row(world: &World) -> (Value, PathBuf, PathBuf) {
    let (connections, context) = super::super::super::agents_owners_ai::connections(&world.values).expect("FN-2 owner");
    let context = super::super::super::agents_owners_ai::explicit_homes(context).unwrap();
    let (home, marker) = managed_claude_account(world, &context);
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
    (choice, home, marker)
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

fn launches(world: &World) -> usize {
    std::fs::read_dir(&world.fake_dir).unwrap()
        .filter(|entry| entry.as_ref().unwrap().file_name().to_string_lossy().starts_with("launch."))
        .count()
}

/// The control requests the fake CLI received, in order.
fn controls(world: &World) -> Vec<Value> {
    std::fs::read_to_string(world.fake_dir.join("controls")).unwrap_or_default().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

fn run_to_end(world: &World, run: &str) -> Value {
    let streamed = post(world, &format!("{RUNS}/{run}/run/stream"), json!({}));
    assert_eq!(streamed.status, 200, "{}", streamed.body);
    settle(world, run, terminal)
}

pub(super) fn scenario(world: &World) {
    let (choice, home, marker) = automatic_row(world);
    let home_text = home.to_str().unwrap();
    set_mode(world, "answer");

    // 0. The CLI does not answer about its sign-in: no message is refused for it. Each one starts
    // afresh, and the second is handed the conversation's history. An earlier check of the sign-in
    // would stand in for the missing answer, so there is none here.
    let verified = std::fs::read(&marker).unwrap();
    std::fs::remove_file(&marker).unwrap();
    let (first, conversation) = start_automatic(world, &choice, None, "e2e-default-unanswered", "Say hello while nobody answers", json!({}));
    let (finished, initial) = stream_turn(world, &first, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    let (second, _) = start_automatic(world, &choice, Some(&conversation), "e2e-default-unanswered-second", "And once more", json!({}));
    let (finished, next) = stream_turn(world, &second, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(initial.values("--resume").is_empty() && next.values("--resume").is_empty());
    assert_ne!(initial.session(), next.session());
    assert!(cli_inputs(world).last().unwrap().to_string().contains("Say hello while nobody answers"));
    std::fs::write(world.fake_dir.join("auth-status.json"),
        r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"default-subject@fixture.invalid","subscriptionType":"max"}"#).unwrap();
    std::fs::write(&marker, verified).unwrap();

    let before = turn_count(&world.fake_dir);
    let inputs_before = cli_inputs(world).len();

    // 1. Pick Automatic: the run starts the CLI on its own default, in the account's own home.
    let (first, conversation) = start_automatic(world, &choice, None, "e2e-default-first", "Say hello on your own default", json!({}));
    let (finished, initial) = stream_turn(world, &first, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(initial.values("--model").is_empty() && initial.values("--effort").is_empty());
    assert!(initial.values("--resume").is_empty());
    assert_eq!(initial.number, 1);
    let launched = initial.env();
    assert_eq!(launched.get("CLAUDE_CONFIG_DIR").map(String::as_str), Some(home_text), "the account's own home: {launched:?}");
    assert!(messages(world, &conversation).iter().any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer 1")));
    // The run's binding names no model; the remembered choice is the account's driver and harness.
    assert!(journal_mentions(world, &first, "agent_default"), "the journal keeps the choice it was admitted under");

    // 2. The follow-up turn continues the session: nothing already said is handed over again, and
    // the CLI is told its default as the account's settings name it now.
    let controls_before = controls(world).len();
    std::fs::write(home.join("settings.json"), r#"{"model":"fixture-later-default"}"#).unwrap();
    let (second, same) = start_automatic(world, &choice, Some(&conversation), "e2e-default-second", "And what did I just ask?", json!({}));
    assert_eq!(same, conversation);
    let (finished, next) = stream_turn(world, &second, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(next.values("--model").is_empty() && next.values("--effort").is_empty());
    assert_eq!(initial.session(), next.session());
    let named = controls(world)[controls_before..].iter().filter(|c| c["request"]["subtype"] == "set_model").map(|c| c["request"]["model"].clone()).collect::<Vec<_>>();
    assert_eq!(named, [json!("fixture-later-default")]);
    let inputs = &cli_inputs(world)[inputs_before..];
    assert_eq!(inputs.len(), 2);
    let second_input = inputs[1].to_string();
    assert!(second_input.contains("And what did I just ask?") && !second_input.contains("Fixture answer 1"), "only the new message is sent: {}", inputs[1]);

    // 3. A handoff to an exact model after the default turns: that model's session gets the history too.
    let (third, _) = start_on(world, &world.choice, Some(&conversation), "e2e-default-then-exact", "Now on an exact model", json!({}));
    let (finished, exact) = stream_turn(world, &third, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    let inputs = &cli_inputs(world)[inputs_before..];
    assert_eq!(inputs.len(), 3);
    assert!(inputs[2].to_string().contains("Say hello on your own default"), "the exact model's session got the history: {}", inputs[2]);
    assert_ne!(exact.launch, next.launch);
    exact.option("--model");
    assert_eq!(turn_count(&world.fake_dir), before + 3);
    let launched = launches(world);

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
    assert_eq!(launches(world), launched, "no CLI was started for a refused default");
    assert_eq!(turn_count(&world.fake_dir), before + 3, "no existing CLI took a refused default");

    // 5. The agent works on a message with a file that is no paste, bound to no model. One sent
    // meanwhile, with a file too: the queue takes it, and once the run ends it starts on the
    // account it was sent with, naming no model.
    let queue = format!("/api/codevalanche/workspaces/{}/prompt-queue", world.workspace);
    use base64::Engine;
    let notes = codevalanche_conversations::attachments::upload(&fn4(world), &world.workspace, &json!({"batchId":"cab_notes",
        "fileName":"notes.md","mimeType":"text/markdown","contentBase64":base64::engine::general_purpose::STANDARD.encode("NOTES BODY")})).unwrap()["id"].clone();
    let (busy, talking) = start_automatic(world, &choice, None, "e2e-default-busy", "Work on this first", json!({"attachmentBatchId":"cab_notes","attachmentIds":[notes]}));
    let file = codevalanche_conversations::attachments::upload(&fn4(world), &world.workspace, &json!({"batchId":"cab_queued",
        "fileName":"pasted-context-20261223-101500.md","mimeType":"text/markdown","contentBase64":base64::engine::general_purpose::STANDARD.encode("QUEUED FILE BODY")})).unwrap()["id"].clone();
    let sent = json!({"id":"cq_e2e_default","conversationId":talking,"body":"Then do this one","createdAt":now_iso(),"reasoningEffort":null,"mode":"write",
        "modelChoice":choice,"queuePayloadVersion":2,"nativePermission":{"contractId":"claude-code","value":"plan","native":{"permissionMode":"plan"}},
        "attachmentBatchId":"cab_queued","attachments":[{"id":file,"localId":"local-1","batchId":"cab_queued","fileName":"pasted-context-20261223-101500.md","mimeType":"text/markdown","sizeBytes":16,"kind":"document","previewUrl":null,"error":null,"status":"ready"}]});
    let taken = post(world, &queue, json!({"kind":"enqueue","conversationId":talking,"expectedGeneration":"pqg_0","expectedSequence":0,
        "idempotencyKey":"pqi_enqueue_e2e00000001","priority":"back","payload":sent}));
    assert_eq!((taken.status, &taken.body["ok"]), (200, &json!(true)), "the queue takes it: {}", taken.body);
    let (finished, _) = stream_turn(world, &busy, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    let read = cli_inputs(world).last().unwrap().to_string();
    assert!(read.contains("Work on this first") && read.contains("notes.md"), "the words and the file: {read}");
    assert!(journal_mentions(world, &busy, "\\\"modelId\\\":null"), "the file is bound to Automatic");
    let waiting = get(world, &format!("{queue}?conversationId={talking}")).body["snapshot"].clone();
    let row = &waiting["rows"][0];
    let request = codevalanche_agent_runtime::workspace::queue_dispatch::prepare_dispatch(row).expect("a row that can start");
    let binding = json!({"rowId":row["rowId"],"claimantId":"e2e","claimId":"claim_e2e_default","snapshotSha256":row["snapshotSha256"]});
    let claimed = post(world, &queue, json!({"kind":"claim","conversationId":talking,"expectedGeneration":waiting["queueGeneration"],"expectedSequence":waiting["sequence"],
        "idempotencyKey":"claim-e2e-default","claimantId":"e2e","claimId":"claim_e2e_default","rowId":row["rowId"]}));
    assert_eq!((claimed.status, &claimed.body["ok"]), (200, &json!(true)), "{}", claimed.body);
    // The bodies the wakeup posts, through the same routes.
    let input = codevalanche_agent_runtime::workspace::queue_tick::run_input(&request, &binding, &json!(world.root.to_str().unwrap()), &world.workspace, &talking);
    let started = post(world, RUNS, codevalanche_agent_runtime::workspace::queue_transport::start_body(&input, "req_e2e_queued").unwrap());
    assert_eq!((started.status, &started.body["ok"]), (200, &json!(true)), "start: {}", started.body);
    let queued = started.body["runId"].as_str().unwrap().to_owned();
    let handed = post(world, &format!("{RUNS}/{queued}/input"), codevalanche_agent_runtime::workspace::queue_transport::input_body(&input, &queued, "req_e2e_queued_input").unwrap());
    assert_eq!((handed.status, &handed.body["ok"]), (200, &json!(true)), "input: {}", handed.body);
    let (finished, turn) = stream_turn(world, &queued, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(turn.values("--model").is_empty() && turn.values("--effort").is_empty());
    let read = cli_inputs(world).last().unwrap().to_string();
    assert!(read.contains("Then do this one") && read.contains("QUEUED FILE BODY"), "the words and the file: {read}");
}
