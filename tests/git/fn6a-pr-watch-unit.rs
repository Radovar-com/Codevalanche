use super::*;
use std::cell::RefCell;
use std::rc::Rc;

struct Clock;
impl WatchClock for Clock {
    fn now(&self) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-09-25T08:00:00.000Z")
            .unwrap()
            .with_timezone(&Utc)
    }
}
struct Provider {
    detail: Value,
    reads: Rc<RefCell<Vec<Value>>>,
}
impl WatchProvider for Provider {
    fn get_pull_request(&mut self, input: &Value) -> Result<Value, WatchError> {
        self.reads.borrow_mut().push(input.clone());
        Ok(self.detail.clone())
    }
}
struct Settings(Value);
impl WatchSettings for Settings {
    fn resolve_settings(&mut self, _: &Value) -> Result<Value, WatchError> {
        Ok(self.0.clone())
    }
}
struct Merger {
    requests: Vec<Value>,
}
impl WatchMerger for Merger {
    fn merge_pull_request(&mut self, input: &Value) -> Result<(), WatchError> {
        self.requests.push(input.clone());
        Err(WatchError::new("merge_failed", "GH006: protected branch"))
    }
}
fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/git/fn6a-pr-watch-fixtures.json"
    )))
    .unwrap()
}

#[test]
fn provider_reads_only_the_repository_and_pr_number_and_hands_repairs_to_composer() {
    let f = fixture();
    let reads = Rc::new(RefCell::new(Vec::new()));
    let mut provider = Provider {
        detail: f["detail"].clone(),
        reads: reads.clone(),
    };
    let mut settings = Settings(f["settings"].clone());
    let mut merger = Merger { requests: vec![] };
    let mut registry = WatchRegistry::new(Box::new(Clock), None, 1000, 2000);
    registry.start(&f["target"]);
    let status = registry.tick(&f["target"], &mut provider, &mut settings, &mut merger);
    assert_eq!(
        reads.borrow().as_slice(),
        &[json!({"repositoryPath":f["target"]["repositoryPath"],"number":7})]
    );
    assert_eq!(status["pendingFix"]["acknowledgedAt"], Value::Null);
    assert_eq!(status["pendingFix"]["runId"], Value::Null);
    assert_eq!(status["nextTickAt"], "2026-09-25T08:00:01.000Z");
    assert!(merger.requests.is_empty());
}

#[test]
fn refused_merge_is_attempted_once_through_the_injected_port() {
    let f = fixture();
    let mut detail = f["detail"].clone();
    detail["checks"]["rollup"] = json!("passing");
    let mut provider = Provider {
        detail,
        reads: Rc::new(RefCell::new(Vec::new())),
    };
    let mut settings = Settings(f["settings"].clone());
    let mut merger = Merger { requests: vec![] };
    let mut registry = WatchRegistry::new(Box::new(Clock), None, 1000, 2000);
    registry.start(&f["target"]);
    let status = registry.tick(&f["target"], &mut provider, &mut settings, &mut merger);
    assert_eq!(status["lastError"], "GH006: protected branch");
    let status = registry.tick(&f["target"], &mut provider, &mut settings, &mut merger);
    assert_eq!(
        status["lastPlan"],
        json!({"action":"wait","reason":"merge_already_attempted"})
    );
    assert_eq!(merger.requests.len(), 1);
    assert_eq!(
        merger.requests[0]["repositoryPath"],
        f["target"]["repositoryPath"]
    );
    assert_eq!(merger.requests[0]["method"], "squash");
}

// Ș6 FINAL-8 (28 Nov 2026): one entry this build cannot read no longer empties the whole list, and
// a list that is not read whole is copied aside before the next save writes only what was read.
fn s6_watch(number: u64) -> Value {
    json!({"tenantId":"tenant","workspaceId":"workspace","number":number,"conversationId":null,"startedAt":"2026-11-28T00:00:00.000Z","lastFixKey":null,"mergeAttempted":false})
}
fn s6_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("s6-pr-watches-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn s6_aside(dir: &std::path::Path, bytes: &str) -> bool {
    std::fs::read(dir.join("pull-request-watches.json.corrupt")).is_ok_and(|kept| kept == bytes.as_bytes())
}
fn s6_count(dir: &std::path::Path) -> usize {
    std::fs::read_dir(dir).unwrap().filter_map(Result::ok).count()
}

#[test]
fn s6_one_unreadable_watch_leaves_the_other_watches_in_place() {
    let newer = json!({"tenantId":"tenant","workspaceId":"workspace","number":3,"conversationId":null,"startedAt":"2026-11-28T00:00:00.000Z","lastFixKey":null,"mergeAttempted":false,"addedByANewerBuild":true});
    let raw = json!({"schema":WATCH_SCHEMA,"savedAt":"2026-11-28T00:00:00.000Z","watches":[s6_watch(1),newer,s6_watch(2),s6_watch(1)]}).to_string();
    let read = read_document(&raw);
    assert_eq!(read["ok"], true, "one entry this build cannot read emptied every watched pull request: {read}");
    assert_eq!(read["entries"], json!([s6_watch(1), s6_watch(2)]));
    assert_eq!(read["skipped"], 2);
}

#[test]
fn s6_a_watch_list_not_read_whole_is_kept_aside_once_before_the_next_save() {
    for (case, raw) in [
        ("damaged", format!("{{\"schema\":{},\"watches\":[", json!(WATCH_SCHEMA))),
        ("one entry left out", json!({"schema":WATCH_SCHEMA,"savedAt":"2026-11-28T00:00:00.000Z","watches":[s6_watch(1),{"number":"x"}]}).to_string()),
    ] {
        let dir = s6_dir(case.split(' ').next().unwrap());
        let file = dir.join("pull-request-watches.json");
        std::fs::write(&file, &raw).unwrap();
        // FINAL-8b: loading copies nothing, so a start that saves nothing leaves no copy.
        let (entries, mut pending) = load_document(&file);
        let (_, again) = load_document(&file);
        assert!(pending && again);
        assert_eq!(s6_count(&dir), 1, "{case}: every start made another copy");
        if case == "damaged" { assert!(entries.is_empty()) } else { assert_eq!(entries, vec![s6_watch(1)]) }
        // An older copy of the same bytes (the first FINAL-8 made one at every start) goes.
        std::fs::write(dir.join("pull-request-watches.json.corrupt-1-2"), &raw).unwrap();
        std::fs::write(dir.join("pull-request-watches.json.corrupt-3-4"), "other bytes").unwrap();
        assert!(save_kept(&file, &mut pending, || std::fs::write(&file, "saved").is_ok()));
        assert!(s6_aside(&dir, &raw), "{case}: the list was not kept before the next save");
        assert!(!dir.join("pull-request-watches.json.corrupt-1-2").exists(), "{case}: more than one copy of the same list");
        assert!(dir.join("pull-request-watches.json.corrupt-3-4").exists(), "a copy of other bytes stays");
        assert!(!pending);
        assert!(save_kept(&file, &mut pending, || std::fs::write(&file, "saved again").is_ok()));
        assert!(s6_aside(&dir, &raw), "{case}: a later save replaced the kept copy");
        let _ = std::fs::remove_dir_all(&dir);
    }
    // A list read whole is not copied.
    let dir = s6_dir("whole");
    let file = dir.join("pull-request-watches.json");
    std::fs::write(&file, serialize(&[s6_watch(1)], "2026-11-28T00:00:00.000Z")).unwrap();
    assert_eq!(load_document(&file), (vec![s6_watch(1)], false));
    assert_eq!(s6_count(&dir), 1, "nothing aside");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn s6_the_watches_are_not_saved_when_their_copy_cannot_be_kept() {
    let dir = s6_dir("blocked");
    let file = dir.join("pull-request-watches.json");
    std::fs::write(&file, "{damaged").unwrap();
    std::fs::create_dir(dir.join("pull-request-watches.json.corrupt")).unwrap();
    let (_, mut pending) = load_document(&file);
    let mut wrote = false;
    assert!(!save_kept(&file, &mut pending, || { wrote = true; true }));
    assert!(!wrote, "the list was written over although its copy failed");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{damaged");
    assert!(pending, "the next save tries the copy again");
    let _ = std::fs::remove_dir_all(&dir);
}
