//! Replays Node's thread-retention vertical
//! (`scripts/fn7/thread-retention-oracle.mts`): the policy over awkward
//! inputs, the real job over a real ledger and its undo, and the run row.
use super::*;
use codevalanche_conversations::archive::Admission;
use codevalanche_conversations::Result;
use codevalanche_projects::ProjectsContext;
use std::collections::{BTreeMap, HashMap};

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fn7-automations/thread-retention-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// The oracle's `$undefined` and `$nan` are no value.
fn clock(value: &Value) -> Value {
    match value.as_str() {
        Some("$undefined" | "$nan") => Value::Null,
        _ => value.clone(),
    }
}

// ------------------------------------------------------------ the executor

struct Nothing;
impl Admission for Nothing {
    fn check_current(&self) -> Result<()> {
        Ok(())
    }
}
struct Evidence;
impl ArchiveEvidence for Evidence {
    fn reserve(&self, _: &Context, _: &str, _: &str) -> Result<Box<dyn Admission>> {
        Ok(Box::new(Nothing))
    }
    fn active_conversation_ids(&self, _: &Context, _: &Value) -> Result<Vec<String>> {
        Ok(Vec::new())
    }
    fn queued_conversation_ids(&self, _: &Context, _: &Value, _: &[String]) -> Result<Vec<String>> {
        Ok(Vec::new())
    }
    fn remove_purged_queue(&self, _: &Context, _: &Value, _: &str) -> Result<()> {
        Ok(())
    }
}
/// The queue hold: a conversation Node refused answers Node's own sentence.
#[derive(Default)]
struct Mutation {
    refusals: HashMap<String, String>,
    held: std::sync::Mutex<Vec<String>>,
}
impl ConversationMutation for Mutation {
    fn reserve(&self, _: &Context, _: &str, cid: &str, actor: &str, refuse: bool) -> Result<Box<dyn Admission>> {
        assert!(refuse && actor == "conversation-archived");
        self.held.lock().unwrap().push(cid.to_owned());
        match self.refusals.get(cid) {
            Some(message) => Err(Error::new(500, "", message.clone())),
            None => Ok(Box::new(Nothing)),
        }
    }
    fn retire_retained_and_cancel_wakes(&self, _: &Context, _: &str, _: &str) -> Result<()> {
        panic!("retention never cancels wake-ups");
    }
}

/// A write clock that moves one millisecond at every write, from `start`: the
/// oracle's Node runs under the same clock, so the order the writes stamp
/// (which orders the next listing) is the same on both sides.
fn ticking(start: &str) -> Stamp {
    let next = std::sync::atomic::AtomicI64::new(ms(start) + 1001);
    Arc::new(move || domain::iso(next.fetch_add(1, std::sync::atomic::Ordering::SeqCst)).unwrap())
}

struct World {
    ctx: Context,
    workspace_id: String,
    ledger: std::path::PathBuf,
    titles: Vec<(String, String)>,
}

fn slug(title: &str) -> String {
    format!("cwc_{}", title.replace(' ', "_"))
}

/// A registered project whose ledger is the one Node's job read.
fn world(root: &std::path::Path, scenario: &Value, now: &str) -> World {
    for dir in ["workspaces", "profile", "home", "project"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let projects = ProjectsContext {
        storage_root: root.join("workspaces"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: now.into(),
        authorization: None,
    };
    let manifest = codevalanche_projects::registry::handle(
        &projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name": "Retention oracle", "rootDir": root.join("project"), "fidelityMode": "close"}),
    )
    .unwrap()["workspace"]
        .clone();
    let workspace_id = manifest["id"].as_str().unwrap().to_owned();
    let metadata = codevalanche_projects::registry::metadata_root(&projects, &manifest).unwrap();
    std::fs::create_dir_all(metadata.join(".creator")).unwrap();
    let titles: Vec<(String, String)> = scenario["specs"].as_array().unwrap().iter().map(|s| s["title"].as_str().unwrap().to_owned()).map(|t| (slug(&t), t)).collect();
    let mut text = scenario["before"].to_string();
    let mut by_length: Vec<&(String, String)> = titles.iter().collect();
    by_length.sort_by_key(|(_, title)| std::cmp::Reverse(title.len()));
    for (id, title) in by_length {
        text = text.replace(&format!("@{title}"), id);
    }
    text = text.replace("@workspace", &workspace_id);
    let ledger = metadata.join(".creator/conversations.json");
    // A project nobody created a conversation in has no ledger file (the
    // oracle's `before` for it is only the empty stand-in it reads).
    if !titles.is_empty() {
        std::fs::write(&ledger, text).unwrap();
    }
    World { ctx: Context::new(projects), workspace_id, ledger, titles }
}
impl World {
    /// Our ids as the oracle's titles, our write stamps as `$written`.
    fn named(&self, value: &Value, stamps: &HashSet<String>) -> Value {
        let mut text = value.to_string();
        let mut by_length: Vec<&(String, String)> = self.titles.iter().collect();
        by_length.sort_by_key(|(id, _)| std::cmp::Reverse(id.len()));
        for (id, title) in by_length {
            text = text.replace(id.as_str(), &format!("@{title}"));
        }
        text = text.replace(&self.workspace_id, "@workspace");
        for stamp in stamps {
            text = text.replace(stamp.as_str(), "$written");
        }
        serde_json::from_str(&text).unwrap()
    }
    fn state(&self) -> Value {
        let ledger: Value = std::fs::read_to_string(&self.ledger).map_or(json!({"conversations": []}), |text| serde_json::from_str(&text).unwrap());
        let mut out = Map::new();
        for (id, title) in &self.titles {
            let row = ledger["conversations"].as_array().unwrap().iter().find(|r| r["id"] == id.as_str());
            let record = row.map(|r| &r["archiveRecord"]).filter(|r| r.is_object());
            out.insert(
                title.clone(),
                row.map_or(Value::Null, |r| {
                    json!({"archived": r["archived"], "archiveRecord": record.map_or(Value::Null, |a| json!({"reason": a["reason"], "inactiveDays": a["inactiveDays"], "originProjectless": a["originProjectless"]}))})
                }),
            );
        }
        Value::Object(out)
    }
    fn at(&self, now: &str) -> Context {
        let mut projects = self.ctx.projects.clone();
        projects.now = now.into();
        Context::new(projects)
    }
    fn id(&self, title: &str) -> &str {
        &self.titles.iter().find(|(_, t)| t == title).unwrap().0
    }
}

fn ms(text: &str) -> i64 {
    domain::millis(text).unwrap()
}

/// The sentences Node's hold gave the conversations it refused or failed.
fn refusals(scenario: &Value, world: &World) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for step in scenario["steps"].as_array().unwrap() {
        for key in ["skipped", "failures"] {
            for row in step["receipt"][key].as_array().into_iter().flatten() {
                let title = row["threadId"].as_str().unwrap().trim_start_matches('@');
                out.insert(world.id(title).to_owned(), row["reason"].as_str().unwrap().to_owned());
            }
        }
    }
    out
}

#[test]
fn a_conversation_that_changed_after_the_plan_is_skipped_not_failed() {
    // The fence: the archive carries the `updatedAt` the job read, and the
    // ledger refuses it once the row moved (Node's `expectedUpdatedAt`) or was
    // pinned, which does not move it.
    let vectors = vectors();
    let scenario = &vectors["scenarios"][0];
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let world = world(&root, scenario, vectors["nowIso"].as_str().unwrap());
    /// Pins the row between the plan and the write, as a person would.
    struct Racing(String);
    impl ConversationMutation for Racing {
        fn reserve(&self, ctx: &Context, wid: &str, cid: &str, _: &str, _: bool) -> Result<Box<dyn Admission>> {
            if cid == self.0 {
                conversations::update(ctx, wid, cid, &json!({"pinned": true}))?;
            }
            Ok(Box::new(Nothing))
        }
        fn retire_retained_and_cancel_wakes(&self, _: &Context, _: &str, _: &str) -> Result<()> {
            Ok(())
        }
    }
    let retention = Retention::new(Arc::new(Evidence), Arc::new(Racing(world.id("old idle").to_owned())));
    // A later write instant, so the edit really moves the row's `updatedAt`.
    let ctx = world.at("2026-08-09T12:00:30.000Z");
    let receipt = retention.run(&ctx, &world.workspace_id, ms(vectors["nowIso"].as_str().unwrap())).unwrap();
    let skipped: Vec<&str> = receipt.skipped.iter().map(|s| s.thread_id.as_str()).collect();
    assert!(skipped.contains(&world.id("old idle")), "{skipped:?}");
    assert!(receipt.failures.is_empty(), "{:?}", receipt.failures);
    assert!(receipt.skipped.iter().any(|s| s.reason.contains("changed since this retention action was planned")));
    assert!(!receipt.archived.iter().any(|a| a.thread_id == world.id("old idle")));
}

/// "Mark as unread" is how a person keeps an old chat to come back to. It takes
/// `readAt` away and no longer moves `updatedAt`, so nothing else says it was used.
#[test]
fn a_conversation_marked_unread_to_come_back_to_is_kept() {
    let vectors = vectors();
    let scenario = &vectors["scenarios"][0];
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let world = world(&root, scenario, vectors["nowIso"].as_str().unwrap());
    let ctx = world.at("2026-08-09T12:00:30.000Z");
    // Opened today, with an answer in it from June.
    let id = world.id("old but read");
    let mut ledger: Value = serde_json::from_str(&std::fs::read_to_string(&world.ledger).unwrap()).unwrap();
    for row in ledger["conversations"].as_array_mut().unwrap() {
        if row["id"] == id {
            row["lastActivityId"] = json!("message_june");
            row["lastActivityOrder"] = json!("2026-06-01T12:00:00.000Z|1|message_june");
        }
    }
    std::fs::write(&world.ledger, ledger.to_string()).unwrap();
    conversations::update(&ctx, &world.workspace_id, id, &json!({"readAt": null})).unwrap();
    let retention = Retention::new(Arc::new(Evidence), Arc::new(Mutation::default()));
    let receipt = retention.run(&ctx, &world.workspace_id, ms(vectors["nowIso"].as_str().unwrap())).unwrap();
    assert!(!receipt.archived.iter().any(|a| a.thread_id == id), "archived seconds after it was marked unread");
}

#[test]
fn a_live_run_keeps_its_conversation() {
    // The evidence of a live run reads as `runState: running`, a busy state.
    let vectors = vectors();
    let scenario = &vectors["scenarios"][0];
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let world = world(&root, scenario, vectors["nowIso"].as_str().unwrap());
    struct Live(String);
    impl ArchiveEvidence for Live {
        fn reserve(&self, ctx: &Context, w: &str, c: &str) -> Result<Box<dyn Admission>> {
            Evidence.reserve(ctx, w, c)
        }
        fn active_conversation_ids(&self, _: &Context, _: &Value) -> Result<Vec<String>> {
            Ok(vec![self.0.clone()])
        }
        fn queued_conversation_ids(&self, _: &Context, _: &Value, _: &[String]) -> Result<Vec<String>> {
            Ok(Vec::new())
        }
        fn remove_purged_queue(&self, _: &Context, _: &Value, _: &str) -> Result<()> {
            Ok(())
        }
    }
    let mutation = Arc::new(Mutation::default());
    let retention = Retention::new(Arc::new(Live(world.id("old idle").to_owned())), mutation.clone());
    let ctx = world.at("2026-08-09T12:00:30.000Z");
    let receipt = retention.run(&ctx, &world.workspace_id, ms(vectors["nowIso"].as_str().unwrap())).unwrap();
    assert!(!receipt.archived.iter().any(|a| a.thread_id == world.id("old idle")));
    let entry = receipt.plan["threads"].as_array().unwrap().iter().find(|t| t["id"] == world.id("old idle")).unwrap();
    assert_eq!(entry["verdict"]["reason"], "the thread is busy: its run state is running");
    // It was never held for archive either.
    assert!(!mutation.held.lock().unwrap().iter().any(|id| id == world.id("old idle")));
}

impl Verdict {
    fn json_for_test(&self) -> Value {
        self.json()
    }
}
