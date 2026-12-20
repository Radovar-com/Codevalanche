use codevalanche_missions::{AgentState, Lifecycle, MissionsStore, NewAgent, NewProject, Settings};
use codevalanche_store::{Store, StoreOptions};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command, sync::Arc};

fn store(root: &Path) -> MissionsStore {
    let path = root.join("codevalanche-store/codevalanche.db");
    let (db, report) = Store::open(
        path,
        StoreOptions {
            backup_interval: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(report.migration_hold.is_none());
    MissionsStore::new(Arc::new(db))
}

fn command(action: &str, input: &Path, output: &Path) -> bool {
    let exe = std::env::var_os("PORTABLE_TEST_SHELL")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_codevalanche-portable").into());
    Command::new(exe)
        .arg(action)
        .arg(input)
        .arg(output)
        .status()
        .unwrap()
        .success()
}

#[test]
fn restores_missions_through_the_native_store_without_live_authority() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("profile.cvprofile");
    let target = tmp.path().join("destination");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("settings.json"), "{}").unwrap();
    let s = store(&source);
    s.ensure_project(NewProject {
        workspace_id: "ws1".into(),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        coordinator_conversation_id: "chat1".into(),
        model_id: Some("fiction".into()),
        settings: Settings {
            goal: "Keep the history".into(),
            ..Settings::default()
        },
        migrated_from: None,
    })
    .unwrap();
    s.insert_agents(vec![NewAgent {
        agent_id: "a1".into(),
        workspace_id: "ws1".into(),
        conversation_id: "chat2".into(),
        title: "Research".into(),
        instructions: "Read the notes".into(),
        state: AgentState::Idle,
        worktree_path: None,
    }])
    .unwrap();
    s.push_inbox("ws1", "a1", "message", "Queued example")
        .unwrap();
    s.database()
        .put_document("private", "data", "private", &json!({"apiKey":"PRIVATE"}))
        .unwrap();
    drop(s);
    assert!(command("--profile-export", &source, &archive));
    assert!(!String::from_utf8_lossy(&fs::read(&archive).unwrap()).contains("PRIVATE"));
    fs::rename(&source, tmp.path().join("disconnected")).unwrap();
    assert!(command("--profile-import", &archive, &target));
    let s = store(&target);
    let p = s.project("ws1").unwrap().unwrap();
    assert_eq!(p.settings.goal, "Keep the history");
    assert_eq!(p.lifecycle, Lifecycle::Stopped);
    assert_eq!(p.coordinator_conversation_id, "chat1");
    assert_eq!(
        s.agent("a1").unwrap().unwrap().instructions,
        "Read the notes"
    );
    assert_eq!(
        s.pending_inbox("ws1", "a1").unwrap()[0].body,
        "Queued example"
    );
    assert!(s
        .database()
        .get_document("private", "data")
        .unwrap()
        .is_none());
    assert!(s.database().integrity_check().unwrap().is_empty());
}

#[test]
fn connections_are_inert_metadata_only() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let dest = tmp.path().join("destination");
    let archive = tmp.path().join("archive");
    fs::create_dir_all(source.join("managed-connection-configuration")).unwrap();
    fs::write(source.join("settings.json"), "{}").unwrap();
    let id = "cvconn_00000000-0000-4000-8000-000000000001";
    let uuid = "00000000-0000-4000-8000-000000000002";
    fs::create_dir(source.join("configured-connection-identities")).unwrap();
    fs::write(source.join("configured-connection-identities/codex-primary.json"),
        json!({"schemaVersion":1,"slot":"codex-primary","configuredConnectionId":id,"secret":"PRIVATE"}).to_string()).unwrap();
    let settings = json!({"schemaVersion":1,"entries":[{"schemaVersion":1,"connectionId":id,"agentId":"manual:example","label":"Example","requestId":uuid,
        "revision":1,"registryRevision":null,"requestFingerprint":"a".repeat(64),"state":"initialized","enabledForNewRuns":true,
        "launch":{"command":"PRIVATE","args":["PRIVATE"],"environment":{"TOKEN":"PRIVATE"}},"probe":{"authMethods":["PRIVATE"]},"extension":"PRIVATE"}]});
    fs::write(source.join("acp-connections.json"), settings.to_string()).unwrap();
    let anchor = json!({"schemaVersion":1,"storeId":uuid});
    fs::write(
        source.join("managed-connection-configuration.anchor.json"),
        anchor.to_string(),
    )
    .unwrap();
    let managed = json!({"schemaVersion":1,"storeId":uuid,"entries":[{"connectionId":id,"sourceKey":"slot:codex-primary","revision":1,"label":"Example","enabledForNewRuns":true,"detached":false}],"requests":[{"fingerprint":"PRIVATE"}]});
    fs::write(
        source.join("managed-connection-configuration/state.json"),
        managed.to_string(),
    )
    .unwrap();
    assert!(command("--profile-export", &source, &archive));
    assert!(!String::from_utf8_lossy(&fs::read(&archive).unwrap()).contains("PRIVATE"));
    assert!(command("--profile-import", &archive, &dest));
    let read =
        |name: &str| serde_json::from_slice::<Value>(&fs::read(dest.join(name)).unwrap()).unwrap();
    let config = read("acp-connections.json");
    let row = &config["entries"][0];
    assert_eq!(row["connectionId"], id);
    assert_eq!(row["label"], "Example");
    assert_eq!(row["enabledForNewRuns"], false);
    assert!(row["launch"].is_null() && row["probe"].is_null());
    let state = read("managed-connection-configuration/state.json");
    assert_eq!(state["entries"][0]["connectionId"], id);
    assert_eq!(state["entries"][0]["enabledForNewRuns"], false);
    assert_eq!(read("managed-connection-configuration.anchor.json"), anchor);
    let rows = codevalanche_agent_runtime::acp_connections::store::read_all(&dest).unwrap();
    assert_eq!(rows[0]["connectionId"], id);
    let env = codevalanche_ai_connections::configured::identity::Env::new(dest.to_str());
    assert_eq!(
        codevalanche_ai_connections::configured::identity::read_slot(&env, "codex-primary")
            .unwrap(),
        id
    );
    let rows = codevalanche_ai_connections::configured::managed::read_policy(&env).unwrap();
    assert_eq!(rows[0].connection_id, id);
}

#[test]
fn refuses_a_live_mission_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("archive");
    let db = store(&source);
    assert!(!command("--profile-export", &source, &archive));
    assert!(!archive.exists());
    drop(db);
    assert!(command("--profile-export", &source, &archive));
}
