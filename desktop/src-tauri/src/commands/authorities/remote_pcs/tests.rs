use super::*;
use crate::commands::remote_pcs::{dispatch, validate_response, RemotePcsAuthority as Door};

struct Shim<'a>(&'a RemotePcsAuthority);
impl Door for Shim<'_> {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        self.0.invoke(path, request)
    }
}

fn authority(enabled: bool) -> (tempfile::TempDir, RemotePcsAuthority) {
    let root = tempfile::tempdir().expect("tempdir");
    let authority = RemotePcsAuthority::new(root.path().to_path_buf(), || "Acasa".into(), Arc::new(move || enabled));
    (root, authority)
}

const ID: &str = "0123456789abcdef";

#[test]
fn switched_off_lists_nothing_and_refuses_everything_else() {
    let (_root, mut authority) = authority(false);
    authority.own_name = || panic!("disabled client looked up this PC's name");
    let shim = Shim(&authority);
    assert_eq!(dispatch(&shim, "remotePcs.list", &Value::Null), json!({ "ok": true, "enabled": false, "pcs": [] }));
    for (path, request) in [
        ("remotePcs.connect", json!({ "key": "cva-pair:eyJ2IjozfQ" })),
        ("remotePcs.check", json!({ "pcId": ID })),
        ("remotePcs.rename", json!({ "pcId": ID, "name": "Birou" })),
        ("remotePcs.forget", json!({ "pcId": ID })),
        ("remotePcs.readConversations", json!({ "pcId": ID })),
        ("remotePcs.send", json!({ "pcId": ID, "conversationId": "c1", "text": "hi" })),
        ("remotePcs.stop", json!({ "pcId": ID, "runId": "run_1" })),
        ("remotePcs.followRun", json!({ "pcId": ID, "runId": "run_1" })),
        ("remotePcs.pendingCommands", json!({ "pcId": ID })),
    ] {
        assert_eq!(dispatch(&shim, path, &request), json!({ "ok": false, "error": "feature_disabled" }), "{path}");
    }
    assert!(authority.pcs.get().is_none());
    assert!(authority.runtime.get().is_none());
    // Nothing was opened on disk while off.
    assert!(!_root.path().join("remote-pcs").exists());
}

#[test]
fn remote_pcs_shell_list_completes_an_offline_withdrawal_after_restart() {
    use crate::commands::authorities::mobile_bridge::rust_host;
    let server = tempfile::tempdir().unwrap();
    let root = server.path();
    crate::feature_flags::test_seam::set_remote_pcs(root, true);
    std::fs::write(
        crate::feature_flags::feature_flags_path(root),
        br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":false}}"#,
    ).unwrap();
    assert!(crate::feature_flags::is_remote_pcs_enabled(root));
    // The shell's PC listener (on demand), without the public relay.
    let mut host = rust_host::rust_bridge_factory_with_kinds(
        Arc::new(rust_host::InProcessEngineFactory),
        None,
        Arc::new(rust_host::ProfileSwitches::new(root)),
    )().unwrap();
    let cert = codevalanche_bridge_tls::CertificateStore::open(&root.join("bridge-tls")).unwrap().ensure().unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let start = json!({
        "target": "http://127.0.0.1:9", "launchToken": "synthetic", "port": port,
        "registryPath": root.join("mobile-bridge").join("devices.json"),
        "tls": { "certPemPath": cert.cert_pem_path, "keyPemPath": cert.key_pem_path, "spkiSha256": cert.spki_sha256_base64 }
    });
    let mut call = |method: &str, body| host.call(method, body, Duration::from_secs(10)).unwrap();
    let state = call("start", start.clone());
    assert_eq!(state["status"], "ready");
    assert_eq!(state["boundHost"], "127.0.0.1");
    let (profile, client) = authority(true);
    let key = call("openPairing", Value::Null)["pairingKey"].clone();
    assert_eq!(call("getState", Value::Null)["boundHost"], "0.0.0.0", "a key opens the home network");
    let paired = dispatch(&Shim(&client), "remotePcs.connect", &json!({ "key": key }));
    assert_eq!(paired["pc"]["state"], "waitingForApproval", "{paired}");
    let listed = call("listDevices", Value::Null);
    assert!(paired["pc"]["matchNumber"].is_string());
    assert_eq!(paired["pc"]["matchNumber"], listed["devices"][0]["matchNumber"]);
    let pc = json!({ "pcId": paired["pc"]["id"] });
    call("stop", Value::Null);
    let removed = dispatch(&Shim(&client), "remotePcs.forget", &pc);
    assert_eq!(removed, json!({ "ok": true, "confirmed": false }));
    drop(client);
    // The waiting PC is still on record: the listener comes back on the LAN.
    assert_eq!(call("start", start)["boundHost"], "0.0.0.0");
    assert_eq!(call("listDevices", Value::Null)["devices"].as_array().unwrap().len(), 1);
    let reopened = RemotePcsAuthority::new(profile.path().to_path_buf(), || "Acasa".into(), Arc::new(|| true));
    assert_eq!(dispatch(&Shim(&reopened), "remotePcs.list", &Value::Null)["pcs"], json!([]));
    assert_eq!(call("listDevices", Value::Null)["devices"], json!([]));
    assert!(reopened.pcs().pending_removals().unwrap().is_empty());
    // Its own removal took the last PC: back to this computer only.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while call("getState", Value::Null)["boundHost"] != "127.0.0.1" && std::time::Instant::now() < deadline {
        std::thread::yield_now();
    }
    assert_eq!(call("getState", Value::Null)["boundHost"], "127.0.0.1");
    call("stop", Value::Null);
    crate::feature_flags::test_seam::set_remote_pcs(root, false);
}

#[test]
fn switched_on_with_nothing_paired_lists_an_empty_set() {
    let (_root, authority) = authority(true);
    assert_eq!(dispatch(&Shim(&authority), "remotePcs.list", &Value::Null), json!({ "ok": true, "enabled": true, "pcs": [] }));
}

#[test]
fn a_pasted_line_that_is_not_a_key_is_one_closed_word() {
    let (_root, authority) = authority(true);
    let shim = Shim(&authority);
    assert_eq!(dispatch(&shim, "remotePcs.connect", &json!({ "key": "hello" })), json!({ "ok": false, "error": "pc_key_invalid" }));
    assert_eq!(dispatch(&shim, "remotePcs.rename", &json!({ "pcId": ID, "name": "Birou" })), json!({ "ok": false, "error": "pc_unknown" }));
    assert_eq!(dispatch(&shim, "remotePcs.readConversations", &json!({ "pcId": ID })), json!({ "ok": false, "error": "pc_unknown" }));
    assert_eq!(dispatch(&shim, "remotePcs.check", &json!({ "pcId": ID })), json!({ "ok": true, "pc": null }));
    assert_eq!(dispatch(&shim, "remotePcs.forget", &json!({ "pcId": ID })), json!({ "ok": true, "confirmed": false }));
}

#[test]
fn every_state_becomes_a_row_the_contract_accepts_and_nothing_more() {
    let load = load_summary(
        &json!({ "v": 1, "pressure": { "overall": "severe" }, "cpu": { "usedPercent": 97.26 },
            "memory": { "availableBytes": 1.5e9, "totalBytes": 1.6e10 }, "heaviest": [{ "label": "  Build the app  ", "conversationId": "c1" }] }),
        42,
    );
    assert_eq!(load, Some(json!({ "overall": "severe", "cpuPercent": 97.3, "memoryAvailableBytes": 1.5e9, "memoryTotalBytes": 1.6e10, "receivedAt": 42, "heaviest": "Build the app" })));
    assert_eq!(load_summary(&json!({ "pressure": { "overall": "high" } }), 1), None);
    let states = [
        PcPresence::WaitingForApproval { match_number: "4821".into() },
        PcPresence::WaitingForApproval { match_number: String::new() },
        PcPresence::Connected { route: codevalanche_remote_pc::PcRoute::Home },
        PcPresence::Connected { route: codevalanche_remote_pc::PcRoute::Internet },
        PcPresence::Reconnecting { lost_at: 5 },
        PcPresence::Offline { last_seen_at: None },
        PcPresence::Offline { last_seen_at: Some(9) },
        PcPresence::Revoked,
        PcPresence::NotApproved,
        PcPresence::UpdateHost,
        PcPresence::ClockSkew,
        PcPresence::TurnedOffOnHost,
    ];
    let rows: Vec<Value> = states
        .into_iter()
        .map(|state| row(&PcView { id: ID.into(), name: "x".repeat(80), state }, load.clone()))
        .collect();
    assert_eq!(rows[0]["matchNumber"], "4821");
    assert!(rows[1].get("matchNumber").is_none(), "no number is made up");
    assert_eq!(rows[2]["load"]["overall"], "severe");
    assert_eq!(rows[2]["route"], "home");
    assert_eq!(rows[3]["route"], "internet", "away from home the row says so");
    assert!(rows[7].get("load").is_none(), "a removed PC shows no load");
    assert_eq!(rows[7]["state"], "removed");
    assert_eq!(rows[0]["name"].as_str().map(|name| name.chars().count()), Some(64));
    assert!(validate_response("remotePcs.list", &json!({ "ok": true, "enabled": true, "pcs": rows })).is_ok());
}

#[test]
fn remote_conversations_keep_only_titles_and_text() {
    let options = json!({
        "ok": true,
        "workspaces": [{ "id": "w1", "rootDir": "C:\\Work\\creator", "name": "" }, { "id": "w2", "rootDir": "/home/a/x", "name": "Proiect" }],
        "conversations": [
            { "id": "c1", "workspaceId": "w1", "title": "Fix", "modelId": "codex:gpt-5", "permissionMode": "default", "updatedAt": "2026-12-18T09:00:00Z",
              "messages": [{ "id": "m1", "role": "user", "body": "hi" }, { "id": "m2", "role": "tool", "body": "ls" }, { "id": "m3", "role": "assistant", "body": "ok" }] },
            { "workspaceId": "w1", "title": "no id" }
        ],
        "defaults": { "modelId": "codex:gpt-5" }
    });
    let (workspaces, conversations) = reduce_conversations(&options);
    assert_eq!(workspaces, vec![json!({ "id": "w1", "name": "creator" }), json!({ "id": "w2", "name": "Proiect" })]);
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0], json!({ "id": "c1", "workspaceId": "w1", "title": "Fix", "updatedAt": "2026-12-18T09:00:00Z",
        "messages": [{ "id": "m1", "role": "user", "body": "hi" }, { "id": "m3", "role": "assistant", "body": "ok" }] }));
    let answer = json!({ "ok": true, "workspaces": workspaces, "conversations": conversations, "readAt": 1 });
    assert!(validate_response("remotePcs.readConversations", &answer).is_ok());
}

#[test]
fn the_pace_doubles_while_a_pc_is_silent_and_resets_when_it_answers() {
    let (_root, authority) = authority(true);
    let start = Instant::now();
    assert!(authority.due(ID, start));
    authority.paced(ID, false, start);
    assert!(!authority.due(ID, start + Duration::from_secs(4)));
    assert!(authority.due(ID, start + Duration::from_secs(5)));
    authority.paced(ID, false, start);
    assert!(!authority.due(ID, start + Duration::from_secs(9)));
    authority.paced(ID, true, start);
    assert!(authority.due(ID, start + ANSWERING_PACE));
}

#[test]
fn a_message_goes_where_the_catalog_says_and_no_path_crosses() {
    let options = json!({
        "workspaces": [{ "id": "w1", "name": "Creator", "rootDir": "D:\\Proiecte\\Creator" }],
        "conversations": [
            { "id": "c1", "workspaceId": "w1", "modelId": "gpt-5", "reasoningEffort": "high", "title": "Fix" },
            { "id": "c2", "workspaceId": "w9", "modelId": "gpt-5", "title": "Orphan" },
            { "id": "c3", "workspaceId": "w1", "title": "No model" },
        ],
    });
    let targets = targets_of(&options);
    assert_eq!(targets.len(), 1, "only a conversation with a folder and a model can take a message");
    assert_eq!(
        targets["c1"],
        PlacementTarget { workspace_root: "D:\\Proiecte\\Creator".into(), workspace_id: "w1".into(), model_id: "gpt-5".into(), reasoning_effort: Some("high".into()) }
    );
}

#[test]
fn writes_to_an_unknown_pc_or_run_are_one_closed_word() {
    let (_root, authority) = authority(true);
    let shim = Shim(&authority);
    assert_eq!(dispatch(&shim, "remotePcs.send", &json!({ "pcId": ID, "conversationId": "c1", "text": "hi" })), json!({ "ok": false, "error": "pc_unknown" }));
    // No approval was read for this run, so there is no scope to answer with.
    assert_eq!(
        dispatch(&shim, "remotePcs.answerApproval", &json!({ "pcId": ID, "runId": "run_1", "approvalId": "ap_1", "decision": "allowOnce" })),
        json!({ "ok": false, "error": "pc_run_unknown" })
    );
    assert_eq!(dispatch(&shim, "remotePcs.pendingCommands", &json!({ "pcId": ID })), json!({ "ok": true, "commands": [] }));
    assert_eq!(dispatch(&shim, "remotePcs.resend", &json!({ "pcId": ID, "commandId": "cmd_0123456789" })), json!({ "ok": false, "error": "pc_unknown" }));
    assert_eq!(dispatch(&shim, "remotePcs.discard", &json!({ "pcId": ID, "commandId": "cmd_0123456789" })), json!({ "ok": true }));
    let stop = dispatch(&shim, "remotePcs.stop", &json!({ "pcId": ID, "runId": "run_1" }));
    assert_eq!(stop, json!({ "ok": false, "error": "pc_unknown" }));
}

#[test]
fn remove_answers_whether_the_other_pc_confirmed_in_a_shape_the_contract_takes() {
    let (_root, authority) = authority(true);
    let answer = dispatch(&Shim(&authority), "remotePcs.forget", &json!({ "pcId": ID }));
    // Nobody to tell: not confirmed, and nothing else crosses.
    assert_eq!(answer, json!({ "ok": true, "confirmed": false }));
    assert!(validate_response("remotePcs.forget", &answer).is_ok());
}

struct Measured;
impl ThisPcLoadSource for Measured {
    fn read(&self) -> Result<Value, LoadUnreadable> {
        Ok(json!({ "v": 1, "pressure": { "overall": "none" } }))
    }
}

struct Unreadable;
impl ThisPcLoadSource for Unreadable {
    fn read(&self) -> Result<Value, LoadUnreadable> {
        Err(LoadUnreadable)
    }
}

#[test]
fn the_shell_source_reads_this_pcs_real_load() {
    let _shared = crate::host_load::shared_sampler_test_guard();
    let load = ShellHostLoad.read().expect("a fresh snapshot of this PC");
    assert_eq!(load["v"], 1);
    assert!(load["sampledAt"].is_i64() || load["sampled_at"].is_i64(), "{load}");
    crate::host_load::service().unwatch(crate::host_load::PLACEMENT_WATCHER);
}

#[test]
fn automatic_compares_with_this_pcs_load_and_keeps_the_run_here_only_when_it_cannot_be_read() {
    let (root, authority) = authority(true);
    let request = json!({ "target": "auto", "projectRoot": root.path().to_string_lossy(), "modelId": "gpt-5", "text": "Fix it" });
    // A genuinely failed read: kept here, said plainly.
    assert_eq!(kept_here_reason(true), "keptHere");
    assert_eq!(kept_here_reason(false), "noOtherPc");
    let authority = authority.with_this_pc_load(Arc::new(Unreadable));
    assert_eq!(dispatch(&Shim(&authority), "remotePcs.startRun", &request), json!({ "ok": true, "ranOn": "thisPc", "reason": "noOtherPc" }));
    assert!(validate_response("remotePcs.startRun", &json!({ "ok": true, "ranOn": "thisPc", "reason": "keptHere" })).is_ok());
    // A measured load goes through placement (no other PC here: noOtherPc).
    let authority = authority.with_this_pc_load(Arc::new(Measured));
    assert_eq!(dispatch(&Shim(&authority), "remotePcs.startRun", &request), json!({ "ok": true, "ranOn": "thisPc", "reason": "noOtherPc" }));
}

#[test]
fn automatic_with_no_other_pc_runs_here_and_says_why() {
    let (root, authority) = authority(true);
    let shim = Shim(&authority);
    let request = json!({ "target": "auto", "projectRoot": root.path().to_string_lossy(), "modelId": "gpt-5", "text": "Fix it" });
    let answer = dispatch(&shim, "remotePcs.startRun", &request);
    assert_eq!(answer, json!({ "ok": true, "ranOn": "thisPc", "reason": "noOtherPc" }));
    // A chosen PC that is not paired is one closed word.
    let chosen = dispatch(&shim, "remotePcs.startRun", &json!({ "target": ID, "projectRoot": "C:\\x", "modelId": "gpt-5", "text": "Fix it" }));
    assert_eq!(chosen, json!({ "ok": false, "error": "pc_unknown" }));
    assert!(validate_response("remotePcs.startRun", &answer).is_ok());
}

#[test]
fn the_other_pc_runs_it_only_in_the_same_project_with_the_same_model() {
    let options = json!({ "workspaces": [
        { "id": "w1", "rootDir": "D:\\studio", "repoKey": "k1" },
        { "id": "w2", "rootDir": "D:\\other", "repoKey": "k2" },
    ] });
    assert_eq!(same_project(&options, "k1"), Some(("D:\\studio".to_owned(), Some("w1".to_owned()))));
    assert_eq!(same_project(&options, "k9"), None);
    assert!(has_model(&json!({ "models": [{ "id": "gpt-5" }] }), "gpt-5"));
    assert!(!has_model(&json!({ "models": [{ "id": "gpt-5" }] }), "qwen"));
    let cannot = cannot_run("Laptop", "noModel");
    assert!(validate_response("remotePcs.startRun", &cannot).is_ok());
}

#[test]
fn a_new_run_is_found_in_its_conversation() {
    let conversations = json!({ "conversations": [
        { "id": "old", "workspaceId": "w1", "updatedAt": "2026-12-18T09:00:00Z", "messages": [{ "role": "user", "body": "Fix it" }] },
        { "id": "new", "workspaceId": "w1", "updatedAt": "2026-12-18T10:00:00Z", "messages": [{ "role": "user", "body": "Fix it " }] },
        { "id": "else", "workspaceId": "w2", "updatedAt": "2026-12-18T11:00:00Z", "messages": [{ "role": "user", "body": "Fix it" }] },
    ] });
    assert_eq!(started_conversation(&conversations, &Value::Null, "run_1", Some("w1"), "Fix it").as_deref(), Some("new"));
    let runs = json!({ "runs": [{ "runId": "run_1", "conversationId": "named" }] });
    assert_eq!(started_conversation(&conversations, &runs, "run_1", Some("w1"), "Fix it").as_deref(), Some("named"));
    assert_eq!(started_conversation(&conversations, &Value::Null, "run_1", Some("w3"), "Fix it"), None);
}

#[test]
fn a_write_reply_keeps_its_command_and_a_pending_send_says_so() {
    let done = WriteReply { status: 202, body: json!({ "ok": true, "runId": "run_7", "workspaceRoot": "C:\\x" }), replayed: true };
    let answer = write_result("cmd_0123456789", Some(Ok(done)));
    assert_eq!(answer, json!({ "ok": true, "commandId": "cmd_0123456789", "replayed": true, "runId": "run_7" }));
    assert!(validate_response("remotePcs.send", &answer).is_ok());
    let refused = WriteReply { status: 409, body: json!({ "ok": false, "error": "run_busy" }), replayed: false };
    assert_eq!(write_result("cmd_0123456789", Some(Ok(refused))), json!({ "ok": false, "error": "pc_command_refused", "commandId": "cmd_0123456789" }));
    let unsent = write_result("cmd_0123456789", Some(Err(PcWriteFailure::Unsent)));
    assert_eq!(unsent, json!({ "ok": false, "error": "pc_command_unsent", "commandId": "cmd_0123456789" }));
    assert!(validate_response("remotePcs.send", &unsent).is_ok());
    assert_eq!(write_result("cmd_0123456789", Some(Err(PcWriteFailure::NotConnected))), json!({ "ok": false, "error": "pc_not_connected" }));
}

#[test]
fn the_followed_run_shows_the_answer_and_cards_without_folders() {
    let mut follow = RunFollow::new("run_1");
    follow.answer = "Done.".into();
    follow.approval = Some(json!({
        "approvalId": "ap_1", "scope": "terminal.exec",
        "nativeRequest": { "title": "Run tests", "commandPreview": "npm test", "cwd": "D:\\Proiecte", "allowAlways": { "label": "x" } },
    }));
    follow.question = Some(json!({
        "requestId": "q_1", "toolCallId": "t1",
        "questions": [{ "id": "q", "prompt": "Which?", "multiSelect": false, "allowOther": true, "options": [{ "id": "a", "label": "A", "extra": 1 }] }],
    }));
    let view = follow_view(&follow);
    assert_eq!(view["approval"], json!({ "approvalId": "ap_1", "allowAlways": true, "title": "Run tests", "command": "npm test" }));
    assert_eq!(view["question"], json!({ "requestId": "q_1", "questions": [{ "id": "q", "prompt": "Which?", "multiSelect": false, "allowOther": true, "options": [{ "id": "a", "label": "A" }] }] }));
    assert!(validate_response("remotePcs.followRun", &view).is_ok(), "{view}");
    // A question without words says so, so the window can write it in the person's language.
    follow.question = Some(json!({
        "requestId": "q_2",
        "questions": [{ "id": "q", "prompt": "", "promptCode": "unworded", "multiSelect": false, "allowOther": true, "options": [] }],
    }));
    let unworded = follow_view(&follow);
    assert_eq!(unworded["question"]["questions"][0]["promptCode"], json!("unworded"));
    assert!(validate_response("remotePcs.followRun", &unworded).is_ok(), "{unworded}");
    follow.ended = Some(RunEnd::Cancelled);
    follow.approval = None;
    follow.question = None;
    let ended = follow_view(&follow);
    assert_eq!(ended["ended"], json!("cancelled"));
    assert!(validate_response("remotePcs.followRun", &ended).is_ok());
}

#[test]
fn the_command_to_allow_reaches_the_card_whole() {
    let command = format!("echo {} && rm -rf build", "a".repeat(9_000));
    let mut follow = RunFollow::new("run_1");
    follow.approval = Some(json!({ "approvalId": "ap_1", "nativeRequest": { "commandPreview": command } }));
    let view = follow_view(&follow);
    assert_eq!(view["approval"]["command"].as_str().map(str::len), Some(command.len()));
    assert!(view["approval"]["command"].as_str().unwrap().ends_with("rm -rf build"));
    assert!(validate_response("remotePcs.followRun", &view).is_ok());
}

#[test]
fn a_list_that_cannot_be_read_is_an_error_not_an_empty_list() {
    let (root, authority) = authority(true);
    // A folder where the list file belongs: it cannot be read.
    std::fs::create_dir_all(root.path().join("remote-pcs").join("pcs.json")).unwrap();
    let answer = dispatch(&Shim(&authority), "remotePcs.list", &Value::Null);
    assert_eq!(answer, json!({ "ok": false, "error": "host_authority_unavailable" }));
    assert!(validate_response("remotePcs.list", &answer).is_ok());
}

/// Each word the window shows a sentence for is one the boundary lets through.
#[test]
fn every_reason_the_authority_gives_is_in_the_contract() {
    use codevalanche_remote_pc::store::PcStoreFailure as Store;
    let key = PcConnectFailure::Key;
    for failure in [
        key(KeyRefusal::NotAKey), key(KeyRefusal::VersionUnsupported), key(KeyRefusal::Expired), key(KeyRefusal::Invalid),
        PcConnectFailure::Unreachable, PcConnectFailure::WrongPc, PcConnectFailure::KeyRefused, PcConnectFailure::UpdateHost,
        PcConnectFailure::TurnedOffOnHost, PcConnectFailure::HostRefused, PcConnectFailure::Store(Store::Io),
    ] {
        let answer = refusal(connect_error(failure));
        assert_eq!(validate_response("remotePcs.connect", &answer), Ok(()), "{answer}");
    }
    for failure in [PcReadFailure::UnknownPc, PcReadFailure::NotConnected, PcReadFailure::HostError, PcReadFailure::Store(Store::Io)] {
        let answer = refusal(read_error(failure));
        assert_eq!(validate_response("remotePcs.readConversations", &answer), Ok(()), "{answer}");
    }
    for failure in [PcWriteFailure::UnknownPc, PcWriteFailure::NotConnected, PcWriteFailure::Invalid, PcWriteFailure::Unsent, PcWriteFailure::Store(Store::Io)] {
        let answer = write_result("cmd_0123456789", Some(Err(failure)));
        assert_eq!(validate_response("remotePcs.send", &answer), Ok(()), "{answer}");
    }
    for reason in [
        PlacementCause::LeastBusy, PlacementCause::ThisPcLeastBusy, PlacementCause::ThisPcWithinTie,
        PlacementCause::OthersBusyOrOffline, PlacementCause::NoOtherPc,
    ] {
        let word = reason_word(reason);
        let answer = json!({ "ok": true, "ranOn": "thisPc", "reason": word });
        assert_eq!(validate_response("remotePcs.startRun", &answer), Ok(()), "{word}");
    }
    for word in include_str!("../remote_pcs.rs").split("cannot_run(&name, \"").skip(1).map(|rest| rest.split('"').next().unwrap()) {
        assert_eq!(validate_response("remotePcs.startRun", &cannot_run("Desk", word)), Ok(()), "{word}");
    }
}
