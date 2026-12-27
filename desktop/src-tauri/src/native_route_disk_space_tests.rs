//! n10_h2_07 (route): GET deletes nothing; POST frees only the named row;
//! an unknown row is refused; the route is built only under its switch.
use super::*;
use serde_json::json;

fn body(response: &ExtensionResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

struct Fake {
    list: Vec<Checkout>,
    released: Mutex<u32>,
}
impl Checkouts for Fake {
    fn list(&self) -> Vec<(PathBuf, Option<String>)> {
        self.list.iter().map(|c| (c.path.clone(), c.settled.then(|| "a".repeat(64)))).collect()
    }
    fn release(&self, reviewed: &HashMap<PathBuf, String>) -> Vec<PathBuf> {
        assert_eq!(reviewed.len(), 1);
        *self.released.lock().unwrap() += 1;
        self.list.iter().filter(|c| c.settled).map(|c| c.path.clone()).collect()
    }
}

#[test]
fn n10_h2_07_route_measures_without_deleting_and_frees_only_the_named_row() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    let journal = profile.join("agent-events");
    std::fs::create_dir_all(&journal).unwrap();
    std::fs::write(journal.join("events.jsonl"), [b'x'; 100]).unwrap();
    std::fs::write(journal.join("events.jsonl.compacting-a1"), [b't'; 40]).unwrap();
    let done = dir.path().join("w/.creator-worktrees/done");
    std::fs::create_dir_all(&done).unwrap();
    std::fs::write(done.join("f"), [1u8; 30]).unwrap();
    let fake = Arc::new(Fake { list: vec![Checkout { path: done.clone(), settled: true }], released: Mutex::new(0) });
    let route = DiskSpaceRoute::new(profile.clone(), fake.clone());

    let measured = body(&route.get());
    let row = |v: &Value, id: &str| v["rows"].as_array().unwrap().iter().find(|r| r["id"] == id).cloned().unwrap();
    assert_eq!(row(&measured, "journals")["reclaimableBytes"], 40);
    assert_eq!(row(&measured, "worktrees")["reclaimableBytes"], 30);
    assert!(journal.join("events.jsonl.compacting-a1").is_file(), "GET deletes nothing");
    assert_eq!(*fake.released.lock().unwrap(), 0);

    let cleared = body(&route.post(br#"{"row":"journals"}"#));
    assert_eq!((cleared["row"].as_str(), cleared["freedBytes"].as_u64()), (Some("journals"), Some(40)));
    assert!(!journal.join("events.jsonl.compacting-a1").exists());
    assert!(journal.join("events.jsonl").is_file(), "the live journal stays");
    assert_eq!(*fake.released.lock().unwrap(), 0, "another row is not touched");

    assert_eq!(route.post(br#"{"row":"worktrees"}"#).status, 409);
    assert_eq!(*fake.released.lock().unwrap(), 0);
    let revision = row(&measured, "worktrees")["revision"].clone();
    let cleared = body(&route.post(&serde_json::to_vec(&json!({"row":"worktrees","revision":revision})).unwrap()));
    assert_eq!(cleared["freedBytes"], 30);
    assert_eq!(*fake.released.lock().unwrap(), 1);

    let refused = route.post(br#"{"row":"everything"}"#);
    assert_eq!(refused.status, 400);
}

#[test]
fn the_route_is_built_only_under_its_switch_and_answers_its_own_path() {
    let profile = tempfile::tempdir().unwrap();
    let dir = profile.path().to_string_lossy().into_owned();
    let mut environment = HashMap::new();
    environment.insert(USER_DATA_DIR, dir.as_str());
    assert!(build(&environment).is_none());
    environment.insert(FLAG, "1");
    let route = build(&environment).unwrap();
    assert!(route.matches(PATH));
    assert!(!route.matches("/api/codevalanche-desktop/storage"));
    assert_eq!(route.methods(), &[("GET", "desktop.settings_read"), ("POST", "desktop.settings_write")]);
}

#[test]
fn case12_only_the_previewed_set_can_reach_release() {
    struct Changing(Mutex<Vec<(PathBuf, Option<String>)>>);
    impl Checkouts for Changing {
        fn list(&self) -> Vec<(PathBuf, Option<String>)> {
            self.0.lock().unwrap().clone()
        }
        fn release(&self, _: &HashMap<PathBuf, String>) -> Vec<PathBuf> {
            panic!("a stale confirmation must never reach release");
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let copy = dir.path().join("copy");
    let other = dir.path().join("other");
    std::fs::create_dir(&copy).unwrap();
    std::fs::create_dir(&other).unwrap();
    std::fs::write(copy.join("f"), [1u8; 42]).unwrap();
    std::fs::write(other.join("f"), [1u8; 45]).unwrap();
    let original = (copy.clone(), Some("a".repeat(64)));
    let changed = Some("b".repeat(64));
    let state = Arc::new(Changing(Mutex::new(vec![original.clone()])));
    let route = DiskSpaceRoute::new(dir.path().join("profile"), state.clone());
    let preview = body(&route.get());
    let row = &preview["rows"][2];
    assert_eq!(row["reclaimableBytes"], 42);
    assert_eq!(route.post(br#"{"row":"worktrees"}"#).status, 409);
    let post = serde_json::to_vec(&json!({"row":"worktrees","revision":row["revision"]})).unwrap();
    for list in [
        vec![(copy.clone(), changed.clone())],
        vec![original, (other.clone(), changed)],
        vec![(copy.clone(), None), (other.clone(), None)],
    ] {
        *state.0.lock().unwrap() = list;
        assert_eq!(route.post(&post).status, 409);
    }
    let after = body(&route.get());
    assert_eq!(after["rows"][2]["reclaimableBytes"], 0);
    assert_eq!(after["rows"][2]["bytes"], 87);
    let fake = Arc::new(Fake {
        list: vec![Checkout { path: copy.clone(), settled: true }, Checkout { path: other.clone(), settled: false }],
        released: Mutex::new(0),
    });
    let route = DiskSpaceRoute::new(dir.path().join("profile"), fake.clone());
    let cleared = body(&route.post(&post));
    assert_eq!(*fake.released.lock().unwrap(), 1);
    assert_eq!(cleared["freedBytes"], 42);
    assert!(copy.join("f").exists() && other.join("f").exists());
}
