use super::*;
use codevalanche_fs_journal::turn::TurnStore;
use std::fs;

#[test]
fn selective_undo_is_revision_bound_and_never_falls_back_to_whole_turn() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("selected", 1).unwrap();
    fs::write(root.join("a"), b"keep").unwrap();
    fs::write(root.join("b"), b"remove").unwrap();
    store.finish("selected", 2).unwrap();
    let app = runtime(Arc::new(Owners::default()));
    let read = |view: &str| {
        let mut req = request(&m, "GET", "agent-turns", Value::Null);
        req.query.insert("runId".into(), "selected".into());
        req.query.insert("view".into(), view.into());
        app.dispatch(&c, req).body
    };
    let change = |body: Value| app.dispatch(&c, request(&m, "POST", "agent-turns", body));
    let choices = read("selection");
    assert_eq!(choices["selection"]["selectable"], json!([0, 1]));
    let rev = &choices["selection"]["revision"];
    assert_eq!(rev.as_str().unwrap().len(), 64);
    assert_eq!(choices["selection"]["changes"][1]["path"], "b");
    assert_eq!(read("summary")["summary"]["canSelect"], true);
    for indices in [
        json!([]),
        json!(["1"]),
        json!([-1]),
        json!([null]),
        json!([false]),
        json!([0.5]),
    ] {
        let bad = change(
            json!({"runId":"selected","action":"undoSelected","revision":rev,"indices":indices}),
        );
        assert_eq!(bad.status, 400);
    }
    let stale = change(
        json!({"runId":"selected","action":"undoSelected","revision":"a".repeat(64),"indices":[1]}),
    );
    assert_eq!(stale.status, 409);
    assert!(root.join("a").exists() && root.join("b").exists());
    fs::write(root.join("a"), b"new work").unwrap();
    let selected =
        change(json!({"runId":"selected","action":"undoSelected","revision":rev,"indices":[1]}));
    assert_eq!(selected.status, 200);
    assert_eq!(selected.body["turn"]["undoneSelection"], json!(["b"]));
    assert!(!root.join("b").exists());
    let partial = read("summary");
    assert_eq!(partial["summary"]["counts"]["created"], 1);
    assert_eq!(partial["summary"]["partial"], true);
    assert!(partial["turn"].is_null());
    let redo = change(json!({"runId":"selected","action":"redo"}));
    assert_eq!(redo.status, 200);
    assert_eq!(fs::read(root.join("a")).unwrap(), b"new work");
    assert_eq!(fs::read(root.join("b")).unwrap(), b"remove");
    assert_eq!(read("summary")["summary"]["counts"]["created"], 2);
    assert_eq!(
        change(json!({"runId":"selected","action":"undoSelected","revision":rev,"indices":[1]}))
            .status,
        409
    );
}

/// The selective undo row in a real headless Chromium (Node, esbuild and the
/// repository's Playwright browser), answered by the native service.
#[test]
fn browser_round_trip() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let dir = root.join("src");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("old.txt"), "shared").unwrap();
    fs::write(dir.join("editable.txt"), "before").unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("selected", 1).unwrap();
    fs::rename(dir.join("old.txt"), dir.join("nou-ș.txt")).unwrap();
    fs::write(dir.join("editable.txt"), "after").unwrap();
    fs::write(dir.join("extra.bin"), [0u8, 255, 0]).unwrap();
    store.finish("selected", 2).unwrap();
    drop(store);
    fs::write(dir.join("editable.txt"), "human edit").unwrap();
    let mut child = Command::new("node")
        .current_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../.."))
        .arg("tests/agents/turn-journal-native.mts")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut mutations = Vec::new();
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let method = v["method"].as_str().unwrap();
        let mut req = request(&m, method, "agent-turns", v["body"].clone());
        req.query = serde_json::from_value(v["query"].clone()).unwrap();
        // Recreate the service on every request. No in-memory undo state is shared.
        let response = runtime(Arc::new(Owners::default())).dispatch(&c, req);
        if method == "POST" {
            mutations.push((v["body"]["action"].clone(), response.status));
            let original = response.status == 200 && v["body"]["action"] == "undoSelected";
            assert_eq!(dir.join("old.txt").exists(), original);
            assert_eq!(dir.join("nou-ș.txt").exists(), !original);
            assert_eq!(dir.join("extra.bin").exists(), !original);
            assert_eq!(fs::read_to_string(dir.join("editable.txt")).unwrap(), "human edit");
        }
        writeln!(input, "{}", json!({"status":response.status,"body":response.body})).unwrap();
    }
    assert!(child.wait().unwrap().success());
    assert_eq!(
        mutations,
        vec![(json!("undoSelected"), 200), (json!("redo"), 200), (json!("undoSelected"), 409)]
    );
    assert_eq!(fs::read(dir.join("extra.bin")).unwrap(), [0u8, 255, 0]);
    assert_eq!(fs::read_to_string(dir.join("nou-ș.txt")).unwrap(), "shared");
}

/// A turn still open in the folder may be writing: Undo waits, and says that this is why.
#[test]
fn an_undo_refused_beside_a_working_agent_says_so_and_works_once_it_ends() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("earlier", 1).unwrap();
    fs::write(root.join("a"), b"made").unwrap();
    fs::write(root.join("b"), b"made").unwrap();
    store.finish("earlier", 2).unwrap();
    store.begin("other", 3).unwrap();
    let app = runtime(Arc::new(Owners::default()));
    let change = |body: Value| app.dispatch(&c, request(&m, "POST", "agent-turns", body));
    let mut req = request(&m, "GET", "agent-turns", Value::Null);
    req.query.insert("runId".into(), "earlier".into());
    req.query.insert("view".into(), "selection".into());
    let rev = app.dispatch(&c, req).body["selection"]["revision"].clone();
    for body in [
        json!({"runId":"earlier","action":"undo"}),
        json!({"runId":"earlier","action":"undoSelected","revision":rev,"indices":[1]}),
    ] {
        let refused = change(body);
        assert_eq!((refused.status, &refused.body["agentWorking"]), (409, &json!(true)), "{}", refused.body);
        assert!(refused.body.get("conflicts").is_none());
        assert!(root.join("a").exists() && root.join("b").exists());
    }
    store.finish("other", 4).unwrap();
    fs::write(root.join("b"), b"edited by hand").unwrap();
    let conflict = change(json!({"runId":"earlier","action":"undo"}));
    assert_eq!((conflict.status, conflict.body.get("agentWorking")), (409, None), "{}", conflict.body);
    assert_eq!(conflict.body["conflicts"], json!(["b"]));
    fs::write(root.join("b"), b"made").unwrap();
    assert_eq!(change(json!({"runId":"earlier","action":"undo"})).status, 200);
    assert!(!root.join("a").exists() && !root.join("b").exists());
    store.begin("next", 5).unwrap();
    let redo = change(json!({"runId":"earlier","action":"redo"}));
    assert_eq!((redo.status, &redo.body["agentWorking"]), (409, &json!(true)), "{}", redo.body);
    store.finish("next", 6).unwrap();
}

/// The app closed in the middle of a turn: that turn stays open, but no agent is working.
#[test]
fn an_undo_refused_beside_a_turn_left_by_a_crash_does_not_blame_an_agent() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("earlier", 1).unwrap();
    fs::write(root.join("a"), b"made").unwrap();
    store.finish("earlier", 2).unwrap();
    let mut gone = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--list").stdout(std::process::Stdio::null()).spawn().unwrap();
    store.begin_with_owner("crashed", 3, gone.id()).unwrap();
    gone.wait().unwrap();
    let app = runtime(Arc::new(Owners::default()));
    let refused = app.dispatch(&c, request(&m, "POST", "agent-turns", json!({"runId":"earlier","action":"undo"})));
    assert_eq!((refused.status, refused.body.get("agentWorking")), (409, None), "{}", refused.body);
    assert!(root.join("a").exists());
}
