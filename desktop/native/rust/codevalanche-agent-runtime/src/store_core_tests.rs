//! The store's own tests: the lost acknowledgment, the legacy-handle policy, the lent ids.
//! Moved out of `store.rs` unchanged on 28 Nov 2026 (the file passed its size ceiling).
use super::*;

#[cfg(test)]
mod core_lost_ack {
    use super::*;
    #[test]
    fn durable_commit_with_lost_ack_never_leaves_a_mutable_stale_index() {
        let test_root = std::env::var_os("FN3_TEST_ROOT")
            .expect("FN3_TEST_ROOT must name an owned temporary directory");
        let tmp = tempfile::tempdir_in(test_root).unwrap();
        let root = tmp.path().join("journal");
        let now = "2026-10-28T13:00:00.000Z";
        let config = JournalConfig {
            root_dir: root,
            owner_id: "lost-ack-fixture".into(),
            external_key: None,
            created_at: now.into(),
        };
        let store = RuntimeStore::open(config.clone()).unwrap();
        store.append("run_a","run.started",&json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}),now).unwrap();
        // Inject exactly at the durable writer/owner acknowledgment seam, inside
        // this private test only: commit seq2 but destroy its receiving ticket.
        let event = json!({"v":1,"runId":"run_a","seq":2,"ts":now,"kind":"run.checkpointed","payloadV":1,"payload":{"committed_without_owner_ack":true}});
        match store.writer.as_ref().unwrap().append(event, now.into()) {
            Admission::Admitted(ticket) => drop(ticket),
            _ => panic!("fixture must be admitted"),
        };
        // FIFO processes the lost-ack commit before this stale seq2 proposal.
        assert!(store
            .append("run_a", "run.checkpointed", &json!({"stale":true}), now)
            .is_err());
        assert_eq!(
            store.read_run("run_a").unwrap_err().code,
            "runtime_truth_unknown"
        );
        assert!(store.allocate_id("run").is_err());
        drop(store);
        let recovered = RuntimeStore::open(config).unwrap();
        assert_eq!(recovered.read_run("run_a").unwrap().len(), 2);
        assert_eq!(
            recovered
                .append("run_a", "run.checkpointed", &json!({"recovered":true}), now)
                .unwrap()["seq"],
            3
        );
    }
}

#[cfg(test)]
mod core_shadow_policy {
    use super::*;
    #[test]
    fn opaque_legacy_handles_cannot_be_reused_as_new_grants_keys_or_run_ids() {
        let base = std::env::var_os("FN3_TEST_ROOT")
            .expect("FN3_TEST_ROOT must name an owned temporary directory");
        let t = tempfile::tempdir_in(base).unwrap();
        let root = t.path().join("journal");
        let now = "2026-10-28T13:00:00.000Z";
        let f: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/fn3-agent-runtime/core-node.json"
        ))
        .unwrap();
        let journal =
            codevalanche_agent_durable_writer::Journal::open(&root, now, "fixture-owner").unwrap();
        let anchor = journal.anchor_path().to_owned();
        drop(journal);
        for (name, bytes) in f["legacyStrings"]["files"].as_object().unwrap() {
            std::fs::write(root.join(name), bytes.as_str().unwrap()).unwrap();
        }
        std::fs::write(anchor, f["legacyStrings"]["anchor"].as_str().unwrap()).unwrap();
        std::fs::create_dir_all(root.join("leases")).unwrap();
        for (name, bytes) in f["legacyStrings"]["leases"].as_object().unwrap() {
            std::fs::write(root.join("leases").join(name), bytes.as_str().unwrap()).unwrap();
        }
        let store = RuntimeStore::open(JournalConfig {
            root_dir: root.clone(),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let handle = {
            let index = store.lock().unwrap();
            index.runs[index.positions["run_strings"]].1.events[0]["payload"]["goal"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let before = std::fs::read(root.join("events.jsonl")).unwrap();
        let mut payload = json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[{"scope":handle,"grant":"allow","boundary":"run"}]});
        assert_eq!(
            store
                .append("run_forged", "run.started", &payload, now)
                .unwrap_err()
                .code,
            "legacy_shadow_input_refused"
        );
        payload["permissionSnapshot"] = json!([]);
        payload
            .as_object_mut()
            .unwrap()
            .insert(handle.clone(), json!("forged-key"));
        assert_eq!(
            store
                .append("run_forged", "run.started", &payload, now)
                .unwrap_err()
                .code,
            "legacy_shadow_input_refused"
        );
        assert_eq!(
            store
                .append(&handle, "run.started", &json!({}), now)
                .unwrap_err()
                .code,
            "run_id_invalid"
        );
        assert_eq!(std::fs::read(root.join("events.jsonl")).unwrap(), before);
        store.append("run_legitimate","run.started",&json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}),now).unwrap();
        assert!(std::fs::read(root.join("events.jsonl"))
            .unwrap()
            .starts_with(&before));
    }
}

#[cfg(test)]
mod listed_run_ids_tests {
    use super::*;

    // 28 Nov 2026: the ids and projections the store lends are the ones the copied list gives,
    // in the same order.
    #[test]
    fn ids_and_projections_are_lent_in_the_order_the_copied_list_gives() {
        let base = std::env::var_os("FN3_TEST_ROOT").expect("owned FN3_TEST_ROOT required");
        let tmp = tempfile::tempdir_in(base).unwrap().keep();
        let now = "2026-11-28T10:00:00.000Z";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: tmp.join("journal"),
            owner_id: "listed-ids-fixture".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        for run in ["run_bravo", "run_alpha", "run_charlie"] {
            let start = json!({
                "actor":{"id":"fixture","kind":"local_user"},
                "workspace":{"id":format!("workspace_{run}"),"rootRef":"fixture-root"},
                "permissionSnapshot":[], "goal":"fixture"
            });
            store.append(run, "run.started", &start, now).unwrap();
        }
        store.append("run_alpha", "run.checkpointed", &json!({}), now).unwrap();
        let copied = store.list_runs_for_wire().unwrap();
        let copied_ids: Vec<String> = copied.iter().map(|run| text(&run.logic_view()["runId"]).to_owned()).collect();
        assert_eq!(copied_ids, ["run_bravo", "run_alpha", "run_charlie"]);
        assert_eq!(store.listed_run_ids().unwrap(), copied_ids);
        let mut headers = Vec::new();
        store.for_each_listed_run_header(|v| headers.push(text(&v["runId"]).to_owned())).unwrap();
        assert_eq!(headers, copied_ids);
        let (matching, total) = store.list_runs_matching_header(|v| v["runId"] == "run_alpha").unwrap();
        assert_eq!((matching.len(), total), (1, 3));
        assert_eq!(matching[0].json_stringify(), copied[1].json_stringify());
        assert_eq!(store.read_run_full("run_alpha").unwrap(), store.read_run("run_alpha").unwrap());
        assert_eq!(
            store.listed_run_ids_where(|state| state["workspace"]["id"] != "workspace_run_alpha").unwrap(),
            ["run_bravo", "run_charlie"]
        );
        let mut lent = Vec::new();
        store.for_each_listed_run(|run| lent.push(run.json_stringify())).unwrap();
        assert_eq!(lent, copied.iter().map(|run| run.json_stringify()).collect::<Vec<_>>());
    }
}

#[cfg(all(test, windows))]
mod core_busy_file {
    use super::*;
    use std::{os::windows::fs::OpenOptionsExt, time::Duration};
    const NOW: &str = "2026-10-28T13:00:00.000Z";
    fn hold(root: &std::path::Path) -> std::fs::File {
        std::fs::OpenOptions::new().read(true).share_mode(1).open(root.join("events.jsonl")).unwrap()
    }
    #[test]
    fn an_answer_its_end_and_a_stop_are_written_when_the_journal_file_is_briefly_busy() {
        let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned temporary directory");
        let tmp = tempfile::tempdir_in(base).unwrap();
        let root = tmp.path().join("journal");
        let config = JournalConfig {
            root_dir: root.clone(),
            owner_id: "busy-file-fixture".into(),
            external_key: None,
            created_at: NOW.into(),
        };
        let store = RuntimeStore::open(config.clone()).unwrap();
        let tool = json!({"toolCallId":"agent","capabilityId":"external_agent.run","providerId":"external-agent"});
        let with = |fields: Value| {
            let mut payload = tool.clone();
            payload.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            payload
        };
        for run in ["run_a", "run_b"] {
            store.append(run, "run.started", &json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}), NOW).unwrap();
        }
        store.append("run_a", "tool.requested", &with(json!({"input":{"prompt":"test"},"cancelPolicy":"reversible"})), NOW).unwrap();
        store.append("run_a", "tool.started", &tool, NOW).unwrap();
        let while_busy = |write: &dyn Fn()| {
            let held = hold(&root);
            let (answered, commit) = std::sync::mpsc::channel::<()>();
            std::thread::scope(|scope| {
                scope.spawn(move || {
                    let _ = commit.recv_timeout(Duration::from_millis(150));
                    drop(held);
                });
                write();
                drop(answered);
            });
        };
        while_busy(&|| {
            store.append("run_a", "evidence.added", &with(json!({"kind":"stream_json","content":"a piece of the answer"})), NOW).unwrap();
        });
        while_busy(&|| {
            store.append("run_a", "tool.resolved", &with(json!({"output":{"assistantMessage":"the answer"}})), NOW).unwrap();
        });
        while_busy(&|| {
            store.append("run_a", "run.finished", &json!({"reason":"external_agent_conversation_completed"}), NOW).unwrap();
        });
        while_busy(&|| crate::runtime::cancel_journal(&store, "run_b", "user", NOW).unwrap());
        let kinds = |store: &RuntimeStore, run: &str| json!(store.read_run(run).unwrap().iter().map(|event| event["kind"].clone()).collect::<Vec<_>>());
        let answered = json!(["run.started", "tool.requested", "tool.started", "evidence.added", "tool.resolved", "run.finished"]);
        let stopped = json!(["run.started", "run.cancel.requested", "run.cancelled"]);
        assert_eq!((kinds(&store, "run_a"), kinds(&store, "run_b")), (answered.clone(), stopped.clone()));

        // A file that stays busy: the error is seen, by this write and by whoever asks next.
        let held = hold(&root);
        assert!(store.append("run_c", "run.started", &json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}), NOW).is_err());
        assert_eq!(store.read_run("run_a").unwrap_err().code, "runtime_truth_unknown");
        drop(held);
        drop(store);
        let store = RuntimeStore::open(config).unwrap();
        assert_eq!((kinds(&store, "run_a"), kinds(&store, "run_b")), (answered, stopped));
    }
}
