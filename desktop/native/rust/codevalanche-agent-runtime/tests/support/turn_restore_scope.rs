use super::*;
use codevalanche_fs_journal::turn::{TurnObserver, TurnStatus, TurnStore};
use std::fs;

#[test]
fn restoring_one_of_two_orphans_owned_by_the_same_host_leaves_the_other_alone() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    for id in ["first", "second"] {
        fs::write(root.join(id), "before").unwrap();
    }
    for id in ["first", "second"] {
        store
            .begin_scoped(id, 1, u32::MAX - 1, &[id.into()])
            .unwrap();
        fs::write(root.join(id), "unsaved work").unwrap();
    }
    let app = runtime(Arc::new(Owners::default()));
    let response = app.dispatch(
        &c,
        request(
            &m,
            "POST",
            "agent-turns",
            json!({"runId":"first","action":"restore"}),
        ),
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body["turn"]["status"], "interrupted");
    assert_eq!(fs::read_to_string(root.join("first")).unwrap(), "before");
    assert_eq!(
        fs::read_to_string(root.join("second")).unwrap(),
        "unsaved work"
    );
    assert_eq!(
        store.record("second").unwrap().unwrap().status,
        TurnStatus::Active
    );
}

#[test]
fn an_unknown_turn_must_not_restore_an_unrelated_edited_file() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin_with_owner("orphan", 1, u32::MAX - 1).unwrap();
    fs::write(root.join("result"), "unsaved work").unwrap();
    let app = runtime(Arc::new(Owners::default()));
    let response = app.dispatch(
        &c,
        request(
            &m,
            "POST",
            "agent-turns",
            json!({"runId":"missing","action":"restore"}),
        ),
    );
    assert_eq!(response.status, 409);
    assert_eq!(
        fs::read_to_string(root.join("result")).ok().as_deref(),
        Some("unsaved work")
    );
}

#[test]
fn selecting_a_different_turn_does_not_execute_an_unfinished_undo() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let mut store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("earlier", 1).unwrap();
    store.finish("earlier", 2).unwrap();
    store.begin("latest", 3).unwrap();
    fs::write(root.join("result"), "unsaved work").unwrap();
    store.finish("latest", 4).unwrap();
    store.set_observer(Some(TurnObserver::new(|point| {
        if point == "restore:intent-durable" {
            panic!("simulated interruption")
        }
    })));
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| store.undo("latest", 5))).is_err()
    );
    drop(store);
    let app = runtime(Arc::new(Owners::default()));
    let restore = |id| {
        app.dispatch(
            &c,
            request(
                &m,
                "POST",
                "agent-turns",
                json!({"runId":id,"action":"restore"}),
            ),
        )
    };
    assert_eq!(restore("earlier").status, 409);
    assert_eq!(
        fs::read_to_string(root.join("result")).unwrap(),
        "unsaved work"
    );
    assert_eq!(restore("latest").body["turn"]["status"], "undone");
    assert!(!root.join("result").exists());
}
