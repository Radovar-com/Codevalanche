//! A model launched after the person connected their subscription reaches the
//! picker by itself (`acp_setup::live_models`). Before, the list was the one
//! saved on the day they connected.
use codevalanche_agent_runtime::{
    acp_connections::{store, writer},
    acp_setup::{
        flow::{Dedicated, Dependencies, Fail, Installed, Registry},
        live_models::{due, LiveAcpSource, MAX_AGE},
    },
};
use codevalanche_ai_connections::{configured::ojson::J, feed::AcpSource};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Answer = Result<Value, String>;
struct Program {
    answer: Answer,
    checks: Arc<AtomicUsize>,
    /// Held by a test that looks at the screen while the program is still answering.
    gate: Arc<Mutex<()>>,
    started: mpsc::Sender<()>,
}
impl Dependencies for Program {
    fn platform(&self) -> (&str, &str) {
        ("win32", "x64")
    }
    fn dedicated(&self, _: &str) -> Option<Dedicated> {
        None
    }
    fn install_dedicated(&self, _: &Dedicated, _: &Path) -> Result<Installed, Fail> {
        panic!("nothing is installed for a model list")
    }
    fn registry(&self) -> Option<Registry> {
        None
    }
    fn install(&self, _: &Value, _: &Path) -> Result<Installed, Fail> {
        panic!("nothing is installed for a model list")
    }
    fn probe(&self, _: &Value, _: &Path, authentication: Option<(&str, &str)>, _: Option<&Value>) -> Result<Value, Fail> {
        assert!(authentication.is_none(), "no sign-in is ever started");
        self.checks.fetch_add(1, Ordering::SeqCst);
        let _ = self.started.send(());
        let _open = self.gate.lock().unwrap_or_else(|p| p.into_inner());
        self.answer.clone()
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}
fn row(observed_at: u64) -> Value {
    let mut row: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/antigravity/auto-connection-row.json")).unwrap();
    row["probe"]["observedAt"] = json!(observed_at);
    if cfg!(not(windows)) {
        // The fixture's path is a Windows one; the store takes only this system's own.
        row["launch"]["command"] = json!("/home/person/agy/bin/agy");
        row["installation"]["command"] = json!("/home/person/agy/bin/agy");
    }
    row
}
/// The answer of the same program, with one more model on the account.
fn with_model(id: &str) -> Value {
    let mut probe = row(now_ms())["probe"].clone();
    let options = probe["configOptions"].as_array_mut().and_then(|o| o.iter_mut().find(|o| o["category"] == "model" || o["id"] == "model"));
    match options {
        Some(option) => option["options"].as_array_mut().unwrap().push(json!({"value": id, "name": id})),
        None => probe["models"]["availableModels"].as_array_mut().unwrap().push(json!({"modelId": id, "name": id})),
    }
    probe
}

struct Desk {
    dir: tempfile::TempDir,
    source: LiveAcpSource,
    checks: Arc<AtomicUsize>,
    gate: Arc<Mutex<()>>,
    started: mpsc::Receiver<()>,
    ended: mpsc::Receiver<Result<(), String>>,
}
fn desk(row: Value, answer: Answer) -> Desk {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(store::FILE), json!({"schemaVersion": 1, "entries": [row]}).to_string()).unwrap();
    let (checks, gate) = (Arc::<AtomicUsize>::default(), Arc::<Mutex<()>>::default());
    let (sender, ended) = mpsc::channel();
    let (start, started) = mpsc::channel();
    let doors = (checks.clone(), gate.clone());
    let source = LiveAcpSource::new(
        move |_| Box::new(Program { answer: answer.clone(), checks: doors.0.clone(), gate: doors.1.clone(), started: start.clone() }),
        move |_, outcome| drop(sender.send(outcome.map_err(str::to_owned))),
    );
    Desk { dir, source, checks, gate, started, ended }
}
impl Desk {
    fn listed(&self) -> Vec<String> {
        let J::Obj(entry) = &self.source.read(self.dir.path()).rows[0].entry else { panic!() };
        let J::Arr(models) = &entry.iter().find(|(k, _)| k == "modelReferences").unwrap().1 else { panic!() };
        models.iter().map(|m| {
            let J::Obj(fields) = m else { panic!() };
            match &fields.iter().find(|(k, _)| k == "modelId").unwrap().1 { J::Str(id) => id.to_string(), _ => panic!() }
        }).collect()
    }
    fn saved(&self) -> Value {
        store::list(self.dir.path()).unwrap()[0].clone()
    }
    /// Waits until the program was started.
    fn asked(&self) {
        self.started.recv_timeout(Duration::from_secs(10)).unwrap()
    }
    fn round(&self) -> Result<(), String> {
        self.ended.recv_timeout(Duration::from_secs(10)).unwrap()
    }
}
const OLD: u64 = 1_795_000_000_000;
const NEW: &str = "gemini-9-just-launched";

#[test]
fn a_model_launched_after_connecting_is_listed_without_connecting_again() {
    let desk = desk(row(OLD), Ok(with_model(NEW)));
    let held = desk.gate.lock().unwrap();
    // The picker is answered at once with the saved list, and told to look again.
    let first = desk.source.read(desk.dir.path());
    assert!(first.refreshing);
    assert_eq!(first.rows.len(), 1);
    assert!(!desk.listed().iter().any(|id| id.ends_with(NEW)));
    drop(held);
    desk.round().unwrap();
    assert!(desk.listed().iter().any(|id| id.ends_with(NEW)), "{:?}", desk.listed());
    // The configuration did not change: a kept agent process stays, and so does the sign-in.
    let (before, after) = (row(OLD), desk.saved());
    assert_eq!(after["revision"], before["revision"]);
    assert_eq!(after["probe"]["authenticatedMethodId"], before["probe"]["authenticatedMethodId"]);
    // The list is new now, so nothing is asked again.
    assert_eq!(desk.checks.load(Ordering::SeqCst), 1);
}

#[test]
fn an_agent_that_does_not_answer_keeps_its_list_and_is_not_asked_in_a_loop() {
    let mut signed_out = with_model(NEW);
    signed_out["sessionCreated"] = json!(false);
    for answer in [Err("acp_process_failed".to_owned()), Ok(signed_out)] {
        let desk = desk(row(OLD), answer);
        let before = desk.listed();
        assert!(desk.round().is_err());
        assert_eq!(desk.saved(), row(OLD));
        for _ in 0..3 {
            assert_eq!(desk.listed(), before);
        }
        assert_eq!(desk.checks.load(Ordering::SeqCst), 1);
    }
}

#[test]
fn a_connection_removed_while_it_is_asked_stays_removed() {
    let desk = desk(row(OLD), Ok(with_model(NEW)));
    let held = desk.gate.lock().unwrap();
    assert!(desk.source.read(desk.dir.path()).refreshing);
    desk.asked();
    let saved = desk.saved();
    writer::remove(desk.dir.path(), saved["connectionId"].as_str().unwrap(), saved["revision"].as_u64().unwrap()).unwrap();
    drop(held);
    assert_eq!(desk.round(), Err("acp_configuration_changed".into()));
    assert!(store::list(desk.dir.path()).unwrap().is_empty());
}

#[test]
fn only_a_ready_list_that_is_old_or_older_than_its_program_is_asked() {
    let now = SystemTime::now();
    let fresh = row(now_ms());
    assert!(!due(&fresh, now));
    assert!(due(&fresh, now + MAX_AGE), "an hour later");
    // The person's program updated itself after the list was read.
    let program = tempfile::NamedTempFile::new().unwrap();
    let mut updated = row(now_ms() - 60_000);
    updated["launch"]["command"] = json!(program.path().to_string_lossy());
    assert!(due(&updated, SystemTime::now()));
    for (field, value) in [("state", json!("failed")), ("enabledForNewRuns", json!(false)), ("agentId", json!("manual:mine"))] {
        let mut other = row(OLD);
        other[field] = value;
        assert!(!due(&other, now), "{field}");
    }
    let mut key_bound = row(OLD);
    key_bound["launch"]["credentialConnectionId"] = json!("cvconn_a9e1a9e1-0000-4000-8000-00000000a9e2");
    assert!(!due(&key_bound, now));
    let mut signed_out = row(OLD);
    signed_out["probe"]["sessionCreated"] = json!(false);
    assert!(!due(&signed_out, now));
}

/// The program opened a session, but its answer would leave the person without
/// what they have now: no models, or a sign-in the app no longer recognizes.
#[test]
fn an_answer_that_would_empty_the_list_or_the_sign_in_is_not_saved() {
    let mut no_models = with_model(NEW);
    no_models["configOptions"] = json!([]);
    no_models["models"] = json!({"availableModels": []});
    let mut no_sign_in = with_model(NEW);
    no_sign_in["authMethods"] = json!([{"id": "another-way", "name": "Another way", "type": "agent"}]);
    no_sign_in.as_object_mut().unwrap().remove("authenticatedMethodId");
    for answer in [no_models, no_sign_in] {
        let desk = desk(row(OLD), Ok(answer));
        let before = desk.listed();
        assert!(!before.is_empty());
        let _ = desk.round();
        assert_eq!(desk.listed(), before);
        assert_eq!(desk.saved(), row(OLD));
    }
}

/// Removing a connection removes its own sign-in, also when the program was
/// being asked at that moment and wrote in its folder afterwards.
#[test]
fn a_connection_removed_while_it_is_asked_leaves_no_sign_in_behind() {
    for answer in [Ok(with_model(NEW)), Err("acp_process_failed".to_owned())] {
        let desk = desk(row(OLD), answer);
        let held = desk.gate.lock().unwrap();
        assert!(desk.source.read(desk.dir.path()).refreshing);
        desk.asked();
        let saved = desk.saved();
        let id = saved["connectionId"].as_str().unwrap().to_owned();
        writer::remove(desk.dir.path(), &id, saved["revision"].as_u64().unwrap()).unwrap();
        let home = desk.dir.path().join("acp-homes").join(&id);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("credentials.json"), "{}").unwrap();
        drop(held);
        assert!(desk.round().is_err());
        assert!(!home.exists());
    }
}

/// While the app starts no program is started for a list, and one removed in
/// that time is not started at all.
#[test]
fn a_source_at_rest_answers_at_once_and_starts_nothing_yet() {
    let mut desk = desk(row(OLD), Ok(with_model(NEW)));
    desk.source = desk.source.resting(Duration::from_secs(1));
    let first = desk.source.read(desk.dir.path());
    assert!(first.refreshing);
    assert_eq!(first.rows.len(), 1);
    assert_eq!(desk.checks.load(Ordering::SeqCst), 0);
    let saved = desk.saved();
    writer::remove(desk.dir.path(), saved["connectionId"].as_str().unwrap(), saved["revision"].as_u64().unwrap()).unwrap();
    assert_eq!(desk.round(), Err("acp_configuration_changed".into()));
    assert_eq!(desk.checks.load(Ordering::SeqCst), 0);
}

/// A connection saved before the levels were read is asked again at once,
/// once; Antigravity's saved answer already holds them.
#[test]
fn a_connection_saved_without_its_levels_is_asked_again() {
    let now = SystemTime::now();
    assert!(!due(&row(now_ms()), now));
    let mut saved = row(now_ms());
    saved["probe"].as_object_mut().unwrap().remove("models");
    assert!(due(&saved, now));
    saved["probe"]["thoughtLevels"] = json!({});
    assert!(!due(&saved, now));
}
