//! The app was killed over an agent, and the person wrote in the project before pressing anything:
//! the route closes that turn from the run's own journal and names what stayed.
use super::*;
use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use codevalanche_fs_journal::turn::TurnStore;
use std::{fs, time::UNIX_EPOCH};

fn iso(at: chrono::DateTime<chrono::Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
/// Until the disk stamps a new file later than this moment: it counts time in steps.
fn tick() {
    let (started, folder) = (chrono::Utc::now().timestamp_millis(), tempfile::tempdir().unwrap());
    let stamped = |n: u32| {
        let file = folder.path().join(n.to_string());
        fs::write(&file, "").unwrap();
        fs::metadata(file).unwrap().modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
    };
    assert!((0..1_000_000).any(|n| stamped(n) > started + 1), "the disk's clock stands still");
}

#[test]
fn restore_after_a_crash_takes_back_the_agents_file_and_names_the_persons() {
    // As the app names its runs: too long to be a turn's own name.
    let run = format!("run_{}", "a".repeat(64));
    let turn = workspace::turns::turn_id(&run);
    let (t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let journal = RuntimeStore::open(JournalConfig {
        root_dir: t.path().join("journal"), owner_id: "fixture".into(), external_key: None, created_at: c.now.clone(),
    })
    .unwrap();
    let say = |kind: &str, payload: Value| { journal.append(&run, kind, &payload, &iso(chrono::Utc::now())).unwrap(); };
    fs::write(root.join("agent.txt"), "before").unwrap();
    let ms = || chrono::Utc::now().timestamp_millis();
    tick();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin_with_owner(&turn, ms(), u32::MAX - 1).unwrap();
    say("run.started", json!({"actor":{"id":c.owner_id,"kind":"local_user"},"workspace":{"id":m["id"]},"permissionSnapshot":[]}));
    say("tool.requested", json!({"toolCallId":"tool","capabilityId":"external_agent.run","providerId":"external-agent","input":{}}));
    tick();
    fs::write(root.join("agent.txt"), "agent").unwrap();
    tick();
    say("tool.stdout", json!({"toolCallId":"tool","capabilityId":"external_agent.run","providerId":"external-agent","chunk":"x"}));
    tick();
    fs::write(root.join("notes.txt"), "person").unwrap();
    tick();
    // What the app writes when it comes back says nothing about the agent.
    say("tool.failed", json!({"toolCallId":"tool","capabilityId":"external_agent.run","providerId":"external-agent",
        "error":{"code":"external_agent_interrupted_by_runtime_restart","message":"","retryable":false}}));
    let app = runtime(Arc::new(Owners { reopened: Some(journal.clone()), ..Default::default() }));
    let summary = || {
        let mut get = request(&m, "GET", "agent-turns", Value::Null);
        get.query.insert("runId".into(), run.clone());
        get.query.insert("view".into(), "summary".into());
        app.dispatch(&c, get).body
    };
    assert_eq!(summary()["needsRestore"], true);
    let restored = app.dispatch(&c, request(&m, "POST", "agent-turns", json!({"runId":run,"action":"restore"})));
    assert_eq!((restored.status, &restored.body["turn"]["status"]), (200, &json!("undone")), "{:?}", restored.body);
    assert_eq!(restored.body["turn"]["kept"], json!(["notes.txt"]));
    assert_eq!(fs::read_to_string(root.join("agent.txt")).unwrap(), "before");
    assert_eq!(fs::read_to_string(root.join("notes.txt")).unwrap(), "person");
    assert_eq!(summary()["summary"]["kept"], json!({"files":["notes.txt"],"total":1}));
}
