use codevalanche_conversations::{
    conversations,
    messages::{self, AppendAuthority, Message},
    search, Context, ProjectsContext,
};
use codevalanche_projects::registry;
use serde_json::json;
use std::{collections::BTreeMap, path::PathBuf};
fn setup() -> (tempfile::TempDir, Context, String, String) {
    let base = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT is required"));
    let base = base
        .canonicalize()
        .expect("FN4_TEST_ROOT must already exist");
    let tools = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
        .join(".fn4-tools")
        .canonicalize()
        .unwrap();
    assert!(
        base.starts_with(tools),
        "FN4_TEST_ROOT must be inside this worktree's .fn4-tools"
    );
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "CARGO_TARGET_DIR required"
    );
    std::fs::create_dir_all(&base).unwrap();
    let t = tempfile::tempdir_in(base).unwrap();
    let c = Context::new(ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let w = registry::handle(
        &c.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Generated search tests"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let id = conversations::create(&c, &w, &json!({"title":"Search"})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    (t, c, w, id)
}
fn row(cid: &str, id: &str, body: &str) -> Message {
    serde_json::from_value(json!({"id":id,"conversationId":cid,"role":"user","title":"You","body":body,"createdAt":"2026-10-29T00:00:00.000Z"})).unwrap()
}
#[test]
fn sqlite_v3_selection_keeps_full_history_phrase_order_and_cursor() {
    let (_t, c, w, id) = setup();
    let mut rows = (0..1050)
        .map(|i| row(&id, &format!("m{i:04}"), "cafe scattered noir"))
        .collect::<Vec<_>>();
    rows.push(row(&id, "z-phrase", "Café noir"));
    messages::append(&c, &w, &id, &rows, AppendAuthority::Import).unwrap();
    let result = search::search(&c, &w, "cafe noir", 200, None).unwrap();
    assert_eq!(result["totalMatches"], 1051);
    assert_eq!(result["results"][0]["messageId"], "z-phrase");
    assert_eq!(result["results"][0]["relevance"], 1);
    let second = search::search(&c, &w, "cafe noir", 200, result["nextCursor"].as_str()).unwrap();
    assert_eq!(second["results"].as_array().unwrap().len(), 200);
    assert!(search::search(&c, &w, "cafe", 20, Some("invalid")).is_err());
    let db = rusqlite::Connection::open(
        c.creator_root(&w, "workspace.read")
            .unwrap()
            .join("conversation-search-v1.sqlite"),
    )
    .unwrap();
    assert_eq!(
        db.query_row("SELECT value FROM meta WHERE key='version'", [], |r| r
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "5"
    );
}
#[test]
fn visibility_and_new_append_invalidate_clean_search_index() {
    let (_t, c, w, id) = setup();
    messages::append(
        &c,
        &w,
        &id,
        &[row(&id, "a", "needle")],
        AppendAuthority::Import,
    )
    .unwrap();
    assert_eq!(
        search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"],
        1
    );
    assert_eq!(
        search::search(&c, &w, "needle", 20, Some(" d2NzMToyMA \n")).unwrap()["totalMatches"],
        1
    );
    messages::append(
        &c,
        &w,
        &id,
        &[row(&id, "b", "needle")],
        AppendAuthority::Import,
    )
    .unwrap();
    assert_eq!(
        search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"],
        2
    );
    conversations::update(&c, &w, &id, &json!({"archived":true})).unwrap();
    assert_eq!(
        search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"],
        0
    );
    conversations::update(&c, &w, &id, &json!({"archived":false})).unwrap();
    assert_eq!(
        search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"],
        2
    );
    conversations::delete(&c, &w, &id).unwrap();
    assert_eq!(
        search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"],
        0
    );
}
#[test]
fn short_tokens_nul_and_corrupt_sqlite_are_recovered_from_authoritative_rows() {
    let (_t, c, w, id) = setup();
    messages::append(
        &c,
        &w,
        &id,
        &[row(&id, "nul", "ab\0needle"), row(&id, "short", "x a y")],
        AppendAuthority::Import,
    )
    .unwrap();
    assert_eq!(
        search::search(&c, &w, "needle", 10, None).unwrap()["totalMatches"],
        1
    );
    assert_eq!(
        search::search(&c, &w, "a", 10, None).unwrap()["totalMatches"],
        2
    );
    let file = c
        .creator_root(&w, "workspace.read")
        .unwrap()
        .join("conversation-search-v1.sqlite");
    std::fs::write(&file, b"broken derivative").unwrap();
    assert_eq!(
        search::search(&c, &w, "needle", 10, None).unwrap()["totalMatches"],
        1
    );
}
/// Speed item 22 (3 Nov 2026): a search while a message write holds the index
/// answers from what is indexed instead of failing with
/// `conversation_search_lock_held` after 2 s.
#[test]
fn search_answers_from_the_index_while_a_write_holds_it() {
    let (_t, c, w, id) = setup();
    messages::append(&c, &w, &id, &[row(&id, "a", "needle")], AppendAuthority::Import).unwrap();
    assert_eq!(search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"], 1);
    let root = c.metadata_root(&w, "workspace.read").unwrap();
    let held = codevalanche_projects::files::lease::DirectoryLease::acquire(
        &c.projects,
        &root,
        ".creator/conversation-search-v1.sqlite.lock",
        "conversation_search_lock_held",
    )
    .unwrap();
    let answer = search::search(&c, &w, "needle", 20, None).unwrap();
    assert_eq!(answer["totalMatches"], 1);
    assert_eq!(answer["results"][0]["messageId"], "a");
    held.finish().unwrap();
}
/// Speed item 22: a conversation's summary moving (a rename, a new message's
/// timestamp) re-applies visibility only; it no longer rebuilds the whole index
/// from every transcript on the next search page.
#[test]
fn a_summary_change_does_not_rebuild_the_whole_index() {
    let (_t, c, w, id) = setup();
    messages::append(&c, &w, &id, &[row(&id, "a", "needle"), row(&id, "b", "needle")], AppendAuthority::Import).unwrap();
    assert_eq!(search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"], 2);
    let file = c.creator_root(&w, "workspace.read").unwrap().join("conversation-search-v1.sqlite");
    // A marker only a full rebuild would erase.
    rusqlite::Connection::open(&file)
        .unwrap()
        .execute("DELETE FROM messages WHERE id='b'", [])
        .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    conversations::update(&c, &w, &id, &json!({"title":"Renamed"})).unwrap();
    assert_eq!(search::search(&c, &w, "needle", 20, None).unwrap()["totalMatches"], 1);
}

// ---- COR-S (5 Dec 2026): Ctrl+F inside a folded step ----------------------

/// A run owner that folds one run's steps the way the steps route does.
struct StepOwner {
    calls: std::sync::Mutex<Vec<String>>,
    settled: std::sync::atomic::AtomicBool,
}
impl StepOwner {
    fn new(settled: bool) -> Self {
        Self { calls: Default::default(), settled: std::sync::atomic::AtomicBool::new(settled) }
    }
    fn calls(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}
impl messages::RuntimeMessageEvidence for StepOwner {
    fn run_status(&self, _: &str, _: &str) -> codevalanche_conversations::Result<Option<String>> {
        Ok(None)
    }
    fn terminal_settlement(&self, _: &str, _: &str, _: &str) -> codevalanche_conversations::Result<Option<messages::NativeSettlement>> {
        Ok(None)
    }
    fn run_step_texts(&self, _: &str, _: &str, run: &str) -> codevalanche_conversations::Result<Option<search::RunStepTexts>> {
        self.calls.lock().unwrap().push(run.to_owned());
        if run != "run-1" {
            return Ok(None);
        }
        Ok(Some(search::step_texts_from_fold(&json!({
            "settled": self.settled.load(std::sync::atomic::Ordering::SeqCst),
            "steps": [
                {"id": "s1", "kind": "file_read", "label": "src/app.ts"},
                {"id": "s2", "kind": "command", "label": "npm test", "output": {"lines": ["running 42 tests", "result: QUARTZ-OUTPUT-4417 ok", "done"]}},
                {"id": "s3", "kind": "command", "label": "cat secret.env", "outputHidden": true, "output": {"lines": ["HIDDEN-VALUE-9903"]}}
            ]
        }))))
    }
}
fn answer(cid: &str, id: &str, run: &str, body: &str) -> Message {
    serde_json::from_value(json!({"id":id,"conversationId":cid,"role":"assistant","title":"model","body":body,"createdAt":"2026-10-29T00:00:01.000Z","runId":run})).unwrap()
}

/// T13 / §5b.5: a string only in a folded command's output is found, and the
/// hit names the run and the step, so the transcript opens exactly that step.
#[test]
fn cor_s_folded_step_output_is_found_and_names_its_step() {
    let (_t, c, w, id) = setup();
    messages::append(&c, &w, &id, &[row(&id, "prompt", "Run the tests"), answer(&id, "reply", "run-1", "All tests pass.")], AppendAuthority::Import).unwrap();
    // The message bodies alone never had it (the defect).
    assert_eq!(search::search(&c, &w, "QUARTZ-OUTPUT-4417", 20, None).unwrap()["totalMatches"], 0);
    let owner = StepOwner::new(true);
    let found = search::search_with_steps(&c, &w, "quartz-output-4417", 20, None, Some(&owner)).unwrap();
    assert_eq!(found["totalMatches"], 1, "{found}");
    let hit = &found["results"][0];
    assert_eq!(hit["messageId"], "reply");
    assert_eq!(hit["matchIn"], "step");
    assert_eq!(hit["runId"], "run-1");
    assert_eq!(hit["stepId"], "s2");
    let snippet = hit["snippet"].as_str().unwrap().encode_utf16().collect::<Vec<_>>();
    let start = hit["snippetMatchStart"].as_u64().unwrap() as usize;
    let length = hit["snippetMatchLength"].as_u64().unwrap() as usize;
    assert_eq!(String::from_utf16_lossy(&snippet[start..start + length]), "QUARTZ-OUTPUT-4417");
    // Two words of one step match it; the words of two different steps do not.
    assert_eq!(search::search_with_steps(&c, &w, "quartz tests", 20, None, Some(&owner)).unwrap()["results"][0]["stepId"], "s2");
    assert_eq!(search::search_with_steps(&c, &w, "quartz app.ts", 20, None, Some(&owner)).unwrap()["totalMatches"], 0);
    // A hidden output is not readable, so it is not searchable.
    assert_eq!(search::search_with_steps(&c, &w, "HIDDEN-VALUE-9903", 20, None, Some(&owner)).unwrap()["totalMatches"], 0);
    // The answer's own words stay a message hit.
    let body = search::search_with_steps(&c, &w, "tests pass", 20, None, Some(&owner)).unwrap();
    assert_eq!(body["results"][0]["messageId"], "reply");
    assert!(body["results"][0].get("matchIn").is_none());
    assert_eq!(owner.calls(), 1, "a settled run is read once");
}

/// Saved history and reopen: the step rows are in the index file, so a new
/// process finds them without reading the run again; an answer rewritten
/// drops its run's rows and the next search reads the run again.
#[test]
fn cor_s_step_index_survives_reopen_and_follows_rewrites() {
    let (_t, c, w, id) = setup();
    messages::append(&c, &w, &id, &[answer(&id, "reply", "run-1", "Done.")], AppendAuthority::Import).unwrap();
    let first = StepOwner::new(true);
    assert_eq!(search::search_with_steps(&c, &w, "QUARTZ-OUTPUT-4417", 20, None, Some(&first)).unwrap()["totalMatches"], 1);
    let reopened = Context::new(c.projects.clone());
    let second = StepOwner::new(true);
    let again = search::search_with_steps(&reopened, &w, "QUARTZ-OUTPUT-4417", 20, None, Some(&second)).unwrap();
    assert_eq!(again["results"][0]["stepId"], "s2");
    assert_eq!(second.calls(), 0, "reopen reads the saved index, not the run");
    messages::append(&reopened, &w, &id, &[answer(&id, "reply", "run-1", "Done again.")], AppendAuthority::Import).unwrap();
    assert_eq!(search::search_with_steps(&reopened, &w, "QUARTZ-OUTPUT-4417", 20, None, Some(&second)).unwrap()["totalMatches"], 1);
    assert_eq!(second.calls(), 1, "the rewritten answer's run is read again");
    conversations::delete(&reopened, &w, &id).unwrap();
    assert_eq!(search::search_with_steps(&reopened, &w, "QUARTZ-OUTPUT-4417", 20, None, Some(&second)).unwrap()["totalMatches"], 0);
}

/// A run still going is read again on the next search until it has ended.
#[test]
fn cor_s_unsettled_run_is_read_again_until_it_ends() {
    let (_t, c, w, id) = setup();
    messages::append(&c, &w, &id, &[answer(&id, "reply", "run-1", "Working")], AppendAuthority::Import).unwrap();
    let owner = StepOwner::new(false);
    for expected in 1..=2 {
        assert_eq!(search::search_with_steps(&c, &w, "QUARTZ-OUTPUT-4417", 20, None, Some(&owner)).unwrap()["totalMatches"], 1);
        assert_eq!(owner.calls(), expected);
    }
    owner.settled.store(true, std::sync::atomic::Ordering::SeqCst);
    search::search_with_steps(&c, &w, "QUARTZ-OUTPUT-4417", 20, None, Some(&owner)).unwrap();
    search::search_with_steps(&c, &w, "QUARTZ-OUTPUT-4417", 20, None, Some(&owner)).unwrap();
    assert_eq!(owner.calls(), 3, "read once more when it settled, then never");
}

/// Index size: one step and one run are bounded; nothing past the bound is kept.
#[test]
fn cor_s_step_text_is_bounded() {
    let line = "x".repeat(300);
    let steps = (0..300)
        .map(|i| json!({"id": format!("s{i}"), "label": "cmd", "output": {"lines": vec![line.clone(); 100]}}))
        .collect::<Vec<_>>();
    let texts = search::step_texts_from_fold(&json!({"settled": true, "steps": steps}));
    assert!(texts.steps.iter().all(|step| step.text.chars().count() <= search::STEP_TEXT_CHARS));
    let total: usize = texts.steps.iter().map(|step| step.text.chars().count()).sum();
    assert!(total <= search::RUN_TEXT_CHARS, "{total}");
    assert!(!texts.steps.is_empty());
}
/// V14: what a conversation is copied to (its search index, its title in the
/// lists, an exported file) holds no key a person or an agent wrote in it. The
/// transcript keeps the exact text: a message is sent again from it.
#[test]
fn a_key_in_a_conversation_is_in_no_copy_of_it() {
    fn holds(path: &std::path::Path, word: &str) -> bool {
        std::fs::read(path).unwrap_or_default().windows(word.len()).any(|window| window == word.as_bytes())
    }
    let (_t, c, w, id) = setup();
    let secret = "aB3xQ9mK2pL7vR4t".repeat(5);
    let keys = [format!("{}{secret}", "xai-"), format!("MY_API_KEY={secret}"), format!("{}{secret}", "sk-")];
    let asked = format!("Use {} to deploy, exactly", keys[0]);
    let mut reply = answer(&id, "a1", "run1", &format!("Saved {} for the deploy", keys[1]));
    reply.title = "Agent".into();
    messages::append(&c, &w, &id, &[row(&id, "u1", &asked), reply], AppendAuthority::Import).unwrap();
    struct Printed(String);
    impl messages::RuntimeMessageEvidence for Printed {
        fn run_status(&self, _: &str, _: &str) -> codevalanche_conversations::Result<Option<String>> {
            Ok(None)
        }
        fn terminal_settlement(&self, _: &str, _: &str, _: &str) -> codevalanche_conversations::Result<Option<messages::NativeSettlement>> {
            Ok(None)
        }
        fn run_step_texts(&self, _: &str, _: &str, _: &str) -> codevalanche_conversations::Result<Option<search::RunStepTexts>> {
            Ok(Some(search::RunStepTexts { steps: vec![search::StepText { id: "s1".into(), text: self.0.clone() }], settled: true }))
        }
    }
    let owner = Printed(format!("cat .env\n{}\nprinted", keys[2]));
    let find = |query: &str| search::search_with_steps(&c, &w, query, 20, None, Some(&owner)).unwrap();
    for (query, words) in [("deploy exactly", "to deploy, exactly"), ("saved", "for the deploy"), ("printed", "printed")] {
        let found = find(query);
        assert_eq!(found["totalMatches"], 1, "{query}: {found}");
        assert!(found.to_string().contains(words) && !found.to_string().contains(&secret[..16]), "{query}: {found}");
    }
    assert_eq!(find(&secret[..24])["totalMatches"], 0);
    let root = c.metadata_root(&w, "workspace.read").unwrap();
    for suffix in ["", "-wal", "-journal"] {
        let file = root.join(format!(".creator/conversation-search-v1.sqlite{suffix}"));
        for case in [&secret[..16], &secret[..16].to_lowercase()] {
            assert!(!holds(&file, case), "{suffix}: {case}");
        }
    }
    // The transcript is exact.
    assert_eq!(messages::list(&c, &w, &id).unwrap()[0].body.to_utf8_lossy(), asked);
    // The key is longer than a title: it is masked before the title is cut.
    let title = conversations::title_from_prompt(&asked).unwrap();
    assert!(title.starts_with("Use ") && title.ends_with("to deploy, exactly") && !title.contains(&secret[..8]), "{title}");
    assert_eq!(conversations::title_from_prompt("Fix the token = getToken() line").as_deref(), Some("Fix the token = getToken() line"));
}
#[test]
fn a_greek_capital_message_does_not_fail_the_search_for_the_others() {
    let (_t, c, w, id) = setup();
    let bodies = ["ΚΟΣΜΟΣ, ΑΘΗΝΑ", "ΚΟΣΜΟΣ,ΑΘΗΝΑ", "ο κόσμος μας 😀", "Κόσμος;"];
    let rows = bodies.iter().enumerate().map(|(i, body)| {
        row(&id, &format!("m{i}"), &format!("{}{body}", "context ".repeat(24)))
    }).collect::<Vec<_>>();
    messages::append(&c, &w, &id, &rows, AppendAuthority::Import).unwrap();
    for query in ["κόσμος", "ΚΟΣΜΟΣ", "κοσμο"] {
        let found = search::search(&c, &w, query, 20, None).unwrap();
        assert_eq!(found["totalMatches"], 4, "{query}");
        for hit in found["results"].as_array().unwrap() {
            let at = |key: &str| hit[key].as_u64().unwrap() as usize;
            let shown = hit["snippet"].as_str().unwrap().encode_utf16()
                .skip(at("snippetMatchStart")).take(at("snippetMatchLength")).collect::<Vec<_>>();
            let shown = String::from_utf16(&shown).unwrap();
            assert_eq!(shown.chars().count(), query.chars().count(), "{query}: {hit}");
            assert!(shown.to_uppercase().starts_with("ΚΟΣΜ") || shown.to_uppercase().starts_with("ΚΌΣΜ"), "{shown}");
        }
    }
}
#[test]
fn a_long_conversation_does_not_hide_an_older_one() {
    let (_t, c, w, long) = setup();
    let older = conversations::create(&c, &w, &json!({"title":"Older"})).unwrap()["id"].as_str().unwrap().to_string();
    let mut old = row(&older, "old", "livrare veche");
    old.created_at = "2026-07-12T11:00:00.000Z".into();
    messages::append(&c, &w, &older, &[old], AppendAuthority::Import).unwrap();
    let page = |query: &str, limit, cursor: Option<&str>| {
        search::search_by_conversation(&c, &w, query, limit, cursor, None).unwrap()
    };
    let ids = |page: &serde_json::Value| page["results"].as_array().unwrap().iter()
        .map(|hit| hit["messageId"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let mut added = 0;
    for count in [998, 999, 1000, 1001] {
        let rows = (added..count).map(|i| row(&long, &format!("m{i:04}"), "livrare noua")).collect::<Vec<_>>();
        messages::append(&c, &w, &long, &rows, AppendAuthority::Import).unwrap();
        added = count;
        let all = page("livrare", 200, None);
        assert_eq!((ids(&all), &all["totalMatches"], &all["nextCursor"]), (vec!["m0000".into(), "old".into()], &json!(2), &json!(null)));
        assert_eq!(search::search(&c, &w, "livrare", 200, None).unwrap()["totalMatches"], count + 1);
    }
    let first = page("livrare", 1, None);
    assert_eq!(ids(&first), ["m0000"]);
    let second = page("livrare", 1, first["nextCursor"].as_str());
    assert_eq!((ids(&second), &second["nextCursor"]), (vec!["old".into()], &json!(null)));
    // Each conversation is shown by its best hit, the exact words before the newer message.
    messages::append(&c, &w, &long, &[row(&long, "z-exact", "noua livrare")], AppendAuthority::Import).unwrap();
    assert_eq!(ids(&page("noua livrare", 200, None)), ["z-exact"]);
}

/// Someone put a link where the index was: its target is not the app's to read or rewrite.
#[cfg(unix)]
#[test]
fn an_index_replaced_by_a_link_is_refused_and_its_target_stays_untouched() {
    let (t, c, w, id) = setup();
    messages::append(&c, &w, &id, &[row(&id, "base", "needle")], AppendAuthority::Import).unwrap();
    assert_eq!(search::search(&c, &w, "needle", 10, None).unwrap()["totalMatches"], 1);
    let index = c.creator_root(&w, "workspace.read").unwrap().join("conversation-search-v1.sqlite");
    let victim = t.path().join("victim");
    std::fs::write(&victim, b"keep").unwrap();
    std::fs::remove_file(&index).unwrap();
    std::os::unix::fs::symlink(&victim, &index).unwrap();
    assert!(search::search(&c, &w, "needle", 10, None).is_err());
    assert_eq!(std::fs::read(&victim).unwrap(), b"keep");
}
