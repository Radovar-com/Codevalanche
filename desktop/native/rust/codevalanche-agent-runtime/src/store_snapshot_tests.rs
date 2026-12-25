use super::*;

#[test]
fn admission_only_copies_matching_starts_in_order_and_preserves_wire_refusals() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    for (id, key) in [
        ("run_a", "unrelated"),
        ("run_b", "old"),
        ("run_c", "current"),
        ("run_d", "current"),
    ] {
        let start = json!({
            "actor":{"id":"fixture","kind":"local_user"},
            "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
            "permissionSnapshot":[], "goal":id, "admissionRequestId":key
        });
        store.append(id, "run.started", &start, &config.created_at).unwrap();
    }
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let ids = |key, historical| store.admission_starts(key, historical).unwrap()
        .into_iter().map(|(id, _)| id).collect::<Vec<_>>();
    assert!(ids("new", None).is_empty(), "a fresh request must copy no other starts");
    assert_eq!(ids("current", Some("old")), ["run_b", "run_c", "run_d"]);
    assert_eq!(ids("current", None), ["run_c", "run_d"]);
    assert_eq!(ids("new", Some("old")), ["run_b"]);
    assert_eq!(store.first_events_for_wire().unwrap().len(), 4);
    assert!(store.lock().unwrap().runs.iter().all(|(_, r)| !r.history_loaded));

    // A nonmatching event can still refuse the entire walk. Simulate an
    // old string that the ordinary JSON reader cannot represent exactly.
    let shadow = store.decode_journal_line(r#"{"goal":"\ud800"}"#).unwrap();
    assert!(ids("new", None).is_empty(), "a shadow elsewhere cannot require copying every start");
    store.first_events.lock().unwrap().get_mut("run_a").unwrap()["payload"]["goal"] =
        shadow["goal"].clone();
    let starts = store.admission_starts("current", None).unwrap();
    assert_eq!(starts.len(), 3);
    assert_eq!(starts[0].0, "run_a");
    assert_eq!(starts[0].1.try_value().unwrap_err().code, "event_requires_utf16_wire");
}

#[test]
fn live_heads_decode_only_the_authenticated_first_line_of_a_long_run() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    for _ in 0..50 {
        store.append("run_fixture", "run.checkpointed", &json!({}), &config.created_at).unwrap();
    }
    store.append("run_fixture", "run.finished", &json!({}), &config.created_at).unwrap();
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    crate::store_archive::RAW_DECODES.with(|n| n.set(0));
    let starts = store.first_events_for_wire().unwrap();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].1.try_value().unwrap()["kind"], "run.started");
    assert_eq!(crate::store_archive::RAW_DECODES.with(|n| n.get()), 1);
    assert_eq!(store.read_run_for_wire("run_fixture").unwrap().len(), 52);
}

fn decoded_payload(payload: &Value) -> Value {
    snapshot::codec::decode_authenticated(payload).unwrap()
}

fn encoded_payload(payload: Value) -> Value {
    snapshot::codec::encode(payload, &mut snapshot::Metrics::default()).unwrap()
}

#[test]
#[ignore = "manual private-copy diagnostic, exact owned fixture required"]
fn private_copy_snapshot_cache_diagnostic() {
    let path = std::env::var_os("CV1127_B_SNAPSHOT_DIAGNOSTIC")
        .expect("explicit private fixture required");
    let root = PathBuf::from(path);
    assert_eq!(
        root,
        PathBuf::from(r"C:\Temp\Codevalanche1127-B-snapshot-diagnostic-20261105-8e7c2c\journal")
    );
    let config = JournalConfig {
        root_dir: root.clone(),
        owner_id: "b-private-snapshot-diagnostic".into(),
        external_key: None,
        created_at: "2026-11-05T00:00:00.000Z".into(),
    };
    let store =
        RuntimeStore::open(config).unwrap_or_else(|_| panic!("private_fixture_open_failed"));
    let truth = store
        .runtime_truth()
        .unwrap_or_else(|_| panic!("private_fixture_truth_failed"));
    let snapshot = root.join("events.state-snapshot.json");
    eprintln!(
        "b_private_snapshot cache_state={} snapshot_exists={} snapshot_bytes={}",
        truth["snapshotCache"]["state"]
            .as_str()
            .unwrap_or("missing"),
        snapshot.is_file(),
        snapshot.metadata().map(|m| m.len()).unwrap_or(0)
    );
}

fn fixture() -> (PathBuf, JournalConfig) {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("owned FN3_TEST_ROOT required");
    let tmp = tempfile::tempdir_in(base).unwrap();
    let tmp = tmp.keep();
    let config = JournalConfig {
        root_dir: tmp.join("journal"),
        owner_id: "snapshot-fixture".into(),
        external_key: None,
        created_at: "2026-11-05T10:00:00.000Z".into(),
    };
    (tmp, config)
}

#[test]
fn generic_headless_open_remains_verified_and_mutable_after_cached_reopen() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open(config.clone()).unwrap();
    seed(&store);
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open(config.clone()).unwrap();
    assert_eq!(
        store.runtime_truth().unwrap()["verification"]["verified"],
        true,
        "the incumbent generic constructor must not require a desktop frame hook"
    );
    assert_eq!(
        store
            .append(
                "run_fixture",
                "run.checkpointed",
                &json!({}),
                &config.created_at
            )
            .unwrap()["seq"],
        2
    );
}

#[test]
fn owner_alias_never_upgrades_pending_state_and_generic_alias_waits_for_explicit_verification() {
    let (_tmp, config) = fixture();
    let first = RuntimeStore::open(config.clone()).unwrap();
    seed(&first);
    checkpoint(&first);
    drop(first);
    let desktop = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let alias = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert!(Arc::ptr_eq(&desktop, &alias));
    assert_eq!(
        alias.runtime_truth().unwrap()["verification"]["verified"],
        false
    );
    assert!(RuntimeStore::open(config.clone()).is_err());
    assert!(matches!(
        desktop.writer.as_ref().unwrap().verification_status(),
        codevalanche_agent_durable_writer::VerificationStatus::Pending
    ));
    verify(&desktop);
    let eager_alias = RuntimeStore::open(config).unwrap();
    assert!(Arc::ptr_eq(&desktop, &eager_alias));
    assert_eq!(
        eager_alias.runtime_truth().unwrap()["verification"]["verified"],
        true
    );
}

fn seed(store: &RuntimeStore) {
    store
        .append(
            "run_fixture",
            "run.started",
            &json!({
                "actor":{"id":"fixture","kind":"local_user"},
                "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
                "permissionSnapshot":[], "goal":"fixture"
            }),
            &store.config.created_at,
        )
        .unwrap();
}

fn provider_policy_fixture(owner_route: bool, quota_continuation: bool) -> (Arc<RuntimeStore>, Value) {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open(config).unwrap();
    let mut start = json!({
        "actor":{"id":"fixture","kind":"local_user"},
        "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
        "permissionSnapshot":[], "goal":"fixture"
    });
    if owner_route {
        start["admittedVia"] = json!("owner_route");
    }
    if quota_continuation {
        start["admissionRequestId"] = json!("admission_usage_limit_continuation_fixture");
    }
    let run = "run_fixture";
    let now = &store.config.created_at;
    store.append(run, "run.started", &start, now).unwrap();
    let tool = json!({"toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"fixture",
        "input":{"prompt":"wide synthetic prompt".repeat(4096),"admittedVia":"owner_route"}});
    store.append(run, "tool.requested", &tool, now).unwrap();
    for delivery in ["ready", "claimed"] {
        store.append(run, "run.checkpointed", &json!({"sendDelivery":delivery}), now).unwrap();
    }
    for kind in ["tool.started", "tool.provider_entered"] {
        store.append(run, kind, &json!({"toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"fixture"}), now).unwrap();
    }
    (store, tool)
}

#[test]
fn provider_policy_resident_native_start_reads_only_its_authoritative_facts() {
    use crate::{projection_legacy_strings::count_try_values, runtime::policy};
    for (owner_route, quota_continuation) in [(true, false), (false, true), (true, true), (false, false)] {
        let (store, tool) = provider_policy_fixture(owner_route, quota_continuation);
        let run = "run_fixture";
        let (state, _) = store.read_run_projection(run).unwrap().unwrap();
        state.assert_policy_known().unwrap();
        let previous = policy::provider_context(state.logic_view(), &tool, &store.read_run(run).unwrap());
        let (result, decoded) = count_try_values(|| {
            policy::provider_context_for_run(&store, run, state.logic_view(), &tool)
        });
        let context = result.unwrap();
        assert_eq!(context, previous);
        assert_eq!(context["admittedVia"] == "owner_route", owner_route);
        assert_eq!(context["requireFullConversationContext"] == true, quota_continuation);
        println!("resident history rows=6 decoded rows={decoded}");
        assert_eq!(decoded, 0, "native actor policy needs neither six row decodes nor a copy of the start payload");
    }
}

#[test]
fn provider_policy_nonresident_history_keeps_the_verified_read() {
    use crate::{projection_legacy_strings::count_try_values, runtime::policy};
    let (store, tool) = provider_policy_fixture(true, true);
    let run = "run_fixture";
    let (state, _) = store.read_run_projection(run).unwrap().unwrap();
    let previous = policy::provider_context(state.logic_view(), &tool, &store.read_run(run).unwrap());
    {
        let mut index = store.lock().unwrap();
        let position = index.positions[run];
        index.runs[position].1.events.clear();
        index.runs[position].1.history_loaded = false;
    }
    let (result, decoded) = count_try_values(|| {
        policy::provider_context_for_run(&store, run, state.logic_view(), &tool)
    });
    assert_eq!(result.unwrap(), previous);
    assert_eq!(decoded, 6);
    assert!(store.lock().unwrap().runs.iter().any(|(id, entry)| id == run && entry.history_loaded));
}

#[test]
fn provider_policy_legacy_stdout_tail_keeps_the_wire_refusal() {
    use crate::{projection_legacy_strings::count_try_values, runtime::policy};
    let (store, tool) = provider_policy_fixture(true, false);
    let run = "run_fixture";
    store.append(run, "tool.stdout", &json!({
        "toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"fixture","chunk":"ordinary"
    }), &store.config.created_at).unwrap();
    // The writer rightly refuses an opaque legacy handle as a new append.
    // Model its decoded position in the resident index of an imported log.
    let opaque = store.legacy.decode_raw(r#"{"chunk":"\ud800"}"#).unwrap();
    {
        let mut index = store.lock().unwrap();
        let position = index.positions[run];
        index.runs[position].1.events.last_mut().unwrap()["payload"]["chunk"] = opaque["chunk"].clone();
    }
    let events = store.read_run_for_wire(run).unwrap();
    assert!(events[0].try_value().is_ok(), "the admission row itself is ordinary");
    let state = kernel::replay_wire_events(&events).unwrap();
    state.assert_policy_known().unwrap();
    let (result, decoded) = count_try_values(|| {
        policy::provider_context_for_run(&store, run, state.logic_view(), &tool)
    });
    assert_eq!(result.unwrap_err().code, "event_requires_utf16_wire");
    assert_eq!(decoded, 7);
}

#[test]
fn provider_policy_non_actor_keeps_full_history() {
    use crate::{projection_legacy_strings::count_try_values, runtime::policy};
    let (store, _) = provider_policy_fixture(true, false);
    let run = "run_fixture";
    let (state, _) = store.read_run_projection(run).unwrap().unwrap();
    let tool = json!({"capabilityId":"terminal.exec","input":{"command":"fixture"}});
    let previous = policy::provider_context(state.logic_view(), &tool, &store.read_run(run).unwrap());
    let (result, decoded) = count_try_values(|| {
        policy::provider_context_for_run(&store, run, state.logic_view(), &tool)
    });
    assert_eq!(result.unwrap(), previous);
    assert_eq!(decoded, 6);
}

#[test]
fn b2_run_state_shares_the_committed_projection_and_sequence() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open(config).unwrap();
    seed(&store);
    let (observed, sequence) = store.read_run_projection("run_fixture").unwrap().unwrap();
    let events = store.read_run_for_wire("run_fixture").unwrap();
    let replayed = kernel::replay_wire_events(&events).unwrap();
    assert_eq!(observed.json_stringify(), replayed.json_stringify());
    assert_eq!(sequence, Some(1));
    let index = store.lock().unwrap();
    assert!(
        Arc::ptr_eq(&observed.state, &index.runs[0].1.projection.state),
        "observing committed state replayed the run history"
    );
}

fn checkpoint(store: &RuntimeStore) {
    let mut index = store.lock().unwrap();
    store.persist_state_snapshot(&mut index).unwrap();
}

fn verify(store: &RuntimeStore) {
    use codevalanche_agent_durable_writer::VerificationStatus;
    store.start_background_verification().unwrap();
    for _ in 0..500 {
        match store.writer.as_ref().unwrap().verification_status() {
            VerificationStatus::Verified => return,
            VerificationStatus::Pending | VerificationStatus::Running => {
                std::thread::sleep(Duration::from_millis(2))
            }
            other => panic!("fixture verification failed: {other:?}"),
        }
    }
    panic!("fixture verification did not complete");
}

// A missing automatic checkpoint after a verified replay makes every restart
// replay the whole log. This assertion exercises the actual store/open path.
#[test]
fn verified_open_persists_state_checkpoint_without_event_history() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(
        store.runtime_truth().unwrap()["snapshotCache"]["state"],
        "written"
    );
    let path = config.root_dir.join("events.state-snapshot.json");
    assert!(
        path.is_file(),
        "verified open must persist its state checkpoint"
    );
    let snapshot: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let payload = decoded_payload(&snapshot["payload"]);
    assert!(payload["runs"].is_array());
    assert!(payload.get("events").is_none());
    drop(store);
}

#[test]
fn cache_write_failure_reports_only_fixed_status_and_does_not_poison_durable_append() {
    let (_tmp, config) = fixture();
    std::fs::create_dir_all(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let store = RuntimeStore::open(config).unwrap();
    let truth = store.runtime_truth().unwrap();
    assert_eq!(truth["snapshotCache"]["state"], "write_failed");
    assert!(!store.refresh_state_snapshot(), "a failed cache write is not a successful refresh");
    assert!(truth["snapshotCache"]["rawBytes"].is_u64());
    assert!(truth["snapshotCache"]["compressedBytes"].is_u64());
    assert_eq!(truth["verification"]["verified"], true);
    seed(&store);
    assert_eq!(store.head_sequence("run_fixture").unwrap(), 1);
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
}

#[test]
fn compressed_cache_round_trip_keeps_calculated_state_inside_file_budget() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open(config.clone()).unwrap();
    let goal = "fixture-repeatable-calculated-state ".repeat(4096);
    store
        .append(
            "run_large",
            "run.started",
            &json!({
                "actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},
                "permissionSnapshot":[], "goal":goal
            }),
            &config.created_at,
        )
        .unwrap();
    checkpoint(&store);
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    let bytes = std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let envelope: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        envelope["payload"]["codec"], "zlib-base64",
        "calculated state must use the compact format"
    );
    assert!(envelope["payload"]["rawBytes"].as_u64().unwrap() > 128 * 1024);
    assert!(
        bytes.len() < 16 * 1024,
        "the compact file must fit the small fixture budget without omitting state"
    );
    let cache = &store.runtime_truth().unwrap()["snapshotCache"];
    assert_eq!(cache["rawBytes"], envelope["payload"]["rawBytes"]);
    assert_eq!(
        cache["compressedBytes"],
        envelope["payload"]["compressedBytes"]
    );
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    assert!(store.list_runs_for_wire().unwrap()[0].json_stringify() == expected);
    assert_eq!(
        store.runtime_truth().unwrap()["verification"]["verified"],
        false
    );
}

#[test]
fn legacy_cache_remains_compatible_and_authenticated_bad_compression_falls_back() {
    use base64::Engine;
    for mode in ["legacy-v1", "truncated-stream", "false-size", "body-count"] {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open(config.clone()).unwrap();
        seed(&store);
        let logical = snapshot::payload(&store.lock().unwrap(), &store.legacy).unwrap();
        let mut payload = if mode == "legacy-v1" {
            logical
        } else {
            encoded_payload(logical)
        };
        match mode {
            "truncated-stream" => {
                let mut compressed = base64::engine::general_purpose::STANDARD
                    .decode(payload["data"].as_str().unwrap())
                    .unwrap();
                compressed.pop();
                payload["compressedBytes"] = json!(compressed.len());
                payload["data"] =
                    json!(base64::engine::general_purpose::STANDARD.encode(compressed));
            }
            "false-size" => payload["rawBytes"] = json!(1),
            "body-count" => {
                let mut logical = decoded_payload(&payload);
                logical["eventCount"] = json!(2);
                payload = encoded_payload(logical);
                payload["eventCount"] = json!(1); // Authenticated head remains count 1.
            }
            _ => {}
        }
        let envelope = store
            .writer
            .as_ref()
            .unwrap()
            .exclusive(move |j| j.sign_state_snapshot(payload))
            .unwrap()
            .unwrap();
        std::fs::write(
            config.root_dir.join("events.state-snapshot.json"),
            serde_json::to_vec(&envelope).unwrap(),
        )
        .unwrap();
        drop(store);
        let store = RuntimeStore::open_for_desktop(config).unwrap();
        if mode == "legacy-v1" {
            assert_eq!(
                store.runtime_truth().unwrap()["verification"]["verified"],
                false
            );
            verify(&store);
        } else {
            assert_eq!(
                store.runtime_truth().unwrap()["verification"]["verified"],
                true,
                "{mode}"
            );
        }
        assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
    }
}

#[test]
fn checkpoint_rehydrates_state_and_applies_new_tail_exactly_once() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    checkpoint(&store);
    store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({"tail":true}),
            &config.created_at,
        )
        .unwrap();
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    let scopes = store.run_summary_scopes().unwrap();
    drop(store);

    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(
        store.list_runs_for_wire().unwrap()[0].json_stringify(),
        expected
    );
    assert_eq!(store.run_summary_scopes().unwrap(), scopes);
    assert_eq!(store.head_sequence("run_fixture").unwrap(), 2);
    assert_eq!(
        store.runtime_truth().unwrap()["verification"]["verified"],
        false
    );
    {
        let index = store.lock().unwrap();
        let run = &index.runs[0].1;
        assert_eq!(
            run.events.len(),
            1,
            "only the new tail belongs in memory at open"
        );
        assert_eq!(run.event_count, 2);
        assert!(!run.history_loaded);
    }
    let window = store
        .read_window_for_wire("run_fixture", 1, 10)
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            window.events.len(),
            window.pending_count,
            window.head_sequence
        ),
        (1, 1, 2)
    );
    assert_eq!(window.events[0].try_value().unwrap()["seq"], 2);
    assert!(store.read_run("run_fixture").is_err());
    assert!(store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({}),
            &config.created_at
        )
        .is_err());
    assert!(store.allocate_id("run").is_err());
    assert!(store.sign_accepted_attachment_manifest(&json!({})).is_err());
    verify(&store);
    assert_eq!(
        store.runtime_truth().unwrap()["verification"]["verified"],
        true
    );
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 2);
    assert_eq!(
        store
            .append(
                "run_fixture",
                "run.checkpointed",
                &json!({}),
                &config.created_at
            )
            .unwrap()["seq"],
        3
    );
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 3);
}

#[test]
fn tampered_incompatible_and_truncated_snapshots_fall_back_to_complete_replay() {
    for mode in [
        "tampered",
        "incompatible",
        "truncated",
        "signed-incomplete",
        "signed-wrong-cursor",
    ] {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
        seed(&store);
        checkpoint(&store);
        let path = config.root_dir.join("events.state-snapshot.json");
        let bytes = std::fs::read(&path).unwrap();
        let mut envelope: Value = serde_json::from_slice(&bytes).unwrap();
        match mode {
            "tampered" => envelope["payload"]["ids"]["run"] = json!(99999),
            "incompatible" => envelope["payload"]["schema"] = json!("future-state@999"),
            "truncated" => {}
            "signed-incomplete" => {
                envelope["payload"].as_object_mut().unwrap().remove("data");
                let payload = envelope["payload"].clone();
                envelope = store
                    .writer
                    .as_ref()
                    .unwrap()
                    .exclusive(move |j| j.sign_state_snapshot(payload))
                    .unwrap()
                    .unwrap();
            }
            "signed-wrong-cursor" => {
                let mut payload = decoded_payload(&envelope["payload"]);
                let mut run: Value =
                    serde_json::from_str(payload["runs"][0].as_str().unwrap()).unwrap();
                run["validation"]["count"] = json!(999);
                payload["runs"][0] = json!(serde_json::to_string(&run).unwrap());
                let payload = encoded_payload(payload);
                envelope = store
                    .writer
                    .as_ref()
                    .unwrap()
                    .exclusive(move |j| j.sign_state_snapshot(payload))
                    .unwrap()
                    .unwrap();
            }
            _ => unreachable!(),
        }
        drop(store);
        if mode == "truncated" {
            std::fs::write(&path, &bytes[..bytes.len() / 2]).unwrap();
        } else {
            std::fs::write(&path, serde_json::to_vec(&envelope).unwrap()).unwrap();
        }
        let store = RuntimeStore::open_for_desktop(config).unwrap();
        assert_eq!(store.read_run("run_fixture").unwrap().len(), 1, "{mode}");
        assert_eq!(
            store.runtime_truth().unwrap()["verification"]["verified"],
            true,
            "{mode}"
        );
        assert!(store.lock().unwrap().runs[0].1.history_loaded, "{mode}");
    }
}

#[test]
fn wrong_journal_snapshot_and_interrupted_staging_preserve_canonical_history() {
    let (_tmp_a, config_a) = fixture();
    let a = RuntimeStore::open_for_desktop(config_a.clone()).unwrap();
    seed(&a);
    checkpoint(&a);
    let foreign = std::fs::read(config_a.root_dir.join("events.state-snapshot.json")).unwrap();
    drop(a);
    let (_tmp_b, config_b) = fixture();
    let b = RuntimeStore::open_for_desktop(config_b.clone()).unwrap();
    seed(&b);
    checkpoint(&b);
    drop(b);
    std::fs::write(
        config_b.root_dir.join("events.state-snapshot.json"),
        foreign,
    )
    .unwrap();
    let b = RuntimeStore::open_for_desktop(config_b.clone()).unwrap();
    assert_eq!(b.read_run("run_fixture").unwrap().len(), 1);
    checkpoint(&b);
    drop(b);
    // A process stopped before atomic rename leaves the last complete file.
    std::fs::write(
        config_b
            .root_dir
            .join(".events.state-snapshot.json.interrupted.tmp"),
        b"{\"payload\":",
    )
    .unwrap();
    let b = RuntimeStore::open_for_desktop(config_b).unwrap();
    assert_eq!(b.head_sequence("run_fixture").unwrap(), 1);
    assert!(!b.lock().unwrap().runs[0].1.history_loaded);
    verify(&b);
    assert_eq!(b.read_run("run_fixture").unwrap().len(), 1);
}

#[test]
fn periodic_checkpoint_contains_calculated_state_without_run_events_or_live_originals() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    for i in 2..=256 {
        store
            .append(
                "run_fixture",
                "run.checkpointed",
                &json!({"discardedHistoryMarker":format!("history-{i}")}),
                &config.created_at,
            )
            .unwrap();
    }
    let bytes = std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let envelope: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(envelope["payload"]["eventCount"], 256);
    let payload = decoded_payload(&envelope["payload"]);
    assert!(!serde_json::to_string(&payload)
        .unwrap()
        .contains("discardedHistoryMarker"));
    let run: Value = serde_json::from_str(payload["runs"][0].as_str().unwrap()).unwrap();
    assert!(run["controlEvents"].is_null());
    assert!(run.get("events").is_none());
    assert!(run.get("live").is_none());
}

#[test]
fn b2_no_change_snapshot_check_does_not_scale_with_history() {
    use std::{hint::black_box, time::Instant};

    let (_tmp, config) = fixture();
    let store = RuntimeStore::open(config).unwrap();
    let measure = |n: usize| {
        // Build the real post-replay index in memory. Nothing is due for a
        // snapshot, so this measures the per-append eligibility check alone.
        let rows = (0..n)
            .map(|i| {
                json!({
                    "v": 1,
                    "runId": format!("run_snapshot_b2_{i}"),
                    "seq": 1,
                    "ts": "2026-11-05T10:00:00.000Z",
                    "kind": "run.started",
                    "payloadV": 1,
                    "payload": {
                        "workspace": {"id": "workspace_fixture", "rootRef": "fixture-root"},
                        "goal": "fixture",
                        "actor": {"id": "fixture", "kind": "local_user"},
                        "permissionSnapshot": []
                    }
                })
            })
            .collect();
        let mut index = build_index(rows, &store.legacy.shadows().unwrap()).unwrap();
        assert_eq!(snapshot::event_count(&index), n as u64);
        index.snapshot_at = n as u64;
        let mut samples: Vec<_> = (0..5)
            .map(|_| {
                let start = Instant::now();
                for _ in 0..2_500 {
                    assert!(black_box(store.maybe_snapshot(black_box(&mut index))).is_none());
                }
                start.elapsed()
            })
            .collect();
        samples.sort_unstable();
        samples[2]
    };
    let small = measure(500);
    let large = measure(8_000);
    let ratio = large.as_secs_f64() / small.as_secs_f64();
    println!(
        "B2 snapshot checks=2500 rows=500 ms={:.3} rows=8000 ms={:.3} ratio={ratio:.2}",
        small.as_secs_f64() * 1_000.0,
        large.as_secs_f64() * 1_000.0
    );
    assert!(
        ratio < 4.0,
        "snapshot checks scanned historical runs: {ratio:.2}x"
    );
}

#[test]
fn a_streaming_agent_takes_one_periodic_snapshot_per_spacing_not_one_per_interval() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let snapshot_count = || {
        let bytes = std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap();
        let envelope: Value = serde_json::from_slice(&bytes).unwrap();
        envelope["payload"]["eventCount"].as_u64().unwrap()
    };
    let append = |count: usize| {
        for _ in 0..count {
            store
                .append("run_fixture", "run.checkpointed", &json!({}), &config.created_at)
                .unwrap();
        }
    };
    // The first periodic snapshot is not delayed.
    append(255);
    assert_eq!(snapshot_count(), 256);
    // An agent streaming three more intervals inside the spacing holds no lock for a snapshot.
    append(3 * 256);
    assert_eq!(snapshot_count(), 256, "a snapshot inside the spacing stalls every reader");
    // Once the spacing has passed, the next append past the interval takes one.
    store.lock().unwrap().snapshot_begun = Some(std::time::Instant::now() - snapshot::MIN_SPACING - std::time::Duration::from_secs(1));
    append(1);
    assert_eq!(snapshot_count(), 256 + 3 * 256 + 1);
}

#[test]
fn a_snapshot_encodes_only_the_runs_that_changed_and_writes_the_same_state() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    for _ in 0..255 {
        store
            .append("run_fixture", "run.checkpointed", &json!({}), &config.created_at)
            .unwrap();
    }
    // The periodic snapshot kept each run's entry.
    {
        let index = store.lock().unwrap();
        assert_eq!(snapshot::parts(&index, &store.legacy).unwrap().fresh_runs(), 0, "nothing changed since the snapshot");
    }
    store
        .append("run_fixture", "run.checkpointed", &json!({"after":true}), &config.created_at)
        .unwrap();
    let mut index = store.lock().unwrap();
    assert_eq!(snapshot::parts(&index, &store.legacy).unwrap().fresh_runs(), 1, "only the run that moved is encoded again");
    let reused = snapshot::payload(&index, &store.legacy).unwrap();
    for (_, run) in index.runs.iter_mut() {
        run.snapshot_part = None;
    }
    let encoded = snapshot::payload(&index, &store.legacy).unwrap();
    assert_eq!(reused, encoded, "a kept entry is exactly what encoding the run again gives");
}

#[test]
fn exact_utf16_projection_and_validation_survive_snapshot_round_trip() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/core-node.json"
    ))
    .unwrap();
    for case in fixture["wireCases"].as_array().unwrap() {
        let legacy = crate::store_archive::LegacyReader::new();
        let events = case["events"].as_array().unwrap().clone();
        let index = build_index(events, &legacy.shadows().unwrap()).unwrap();
        let payload = encoded_payload(snapshot::payload(&index, &legacy).unwrap());
        let restored =
            snapshot::restore(&payload, &crate::store_archive::LegacyReader::new()).unwrap();
        assert_eq!(
            restored.runs[0].1.projection.json_stringify(),
            case["encodedState"].as_str().unwrap()
        );
        assert_eq!(
            restored.runs[0].1.validation.verdict(),
            index.runs[0].1.validation.verdict()
        );
        assert!(restored.runs[0].1.events.is_empty());
    }
}

#[test]
fn snapshot_preserves_pending_approvals_questions_grants_and_trial_cursor() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/core-node.json"
    ))
    .unwrap();
    let mut checked = 0;
    for case in fixture["cases"].as_array().unwrap() {
        let events = case["events"].as_array().unwrap();
        for end in 1..=events.len() {
            let legacy = crate::store_archive::LegacyReader::new();
            let Ok(mut index) = build_index(events[..end].to_vec(), &legacy.shadows().unwrap())
            else {
                continue;
            };
            let payload = encoded_payload(snapshot::payload(&index, &legacy).unwrap());
            let mut restored =
                snapshot::restore(&payload, &crate::store_archive::LegacyReader::new()).unwrap();
            assert_eq!(
                restored.runs[0].1.projection.json_stringify(),
                index.runs[0].1.projection.json_stringify(),
                "{} prefix {end}",
                case["name"]
            );
            assert_eq!(
                restored.runs[0].1.validation.verdict(),
                index.runs[0].1.validation.verdict()
            );
            if let Some(next) = events.get(end) {
                assert_eq!(
                    restored.runs[0].1.validation.trial(next),
                    index.runs[0].1.validation.trial(next)
                );
            }
            checked += 1;
        }
    }
    assert!(checked > 20);
}

#[test]
fn shutdown_drain_persists_last_acknowledged_state_and_refuses_new_admission() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    store.drain_for_shutdown().unwrap();
    assert!(store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({}),
            &config.created_at
        )
        .is_err());
    let envelope: Value = serde_json::from_slice(
        &std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(envelope["payload"]["eventCount"], 1);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
}

#[test]
fn live_unmasked_display_overlay_is_excluded_from_checkpoint() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let synthetic_original = "fixture-private-display-673297";
    seed(&store);
    store.append("run_fixture", "tool.requested", &json!({
        "toolCallId":"tool_overlay", "capabilityId":"fixture.echo", "providerId":"fixture", "input":{}
    }), &config.created_at).unwrap();
    let committed = store
        .append(
            "run_fixture",
            "tool.stdout",
            &json!({
                "toolCallId":"tool_overlay", "chunk":format!("password={synthetic_original}")
            }),
            &config.created_at,
        )
        .unwrap();
    let wire = kernel::WireEvent::new(committed, store.legacy.shadows().unwrap());
    assert!(store.encode_live_event(&wire).contains(synthetic_original));
    assert!(!wire.json_stringify().contains(synthetic_original));
    checkpoint(&store);
    let checkpoint =
        std::fs::read_to_string(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let envelope: Value = serde_json::from_str(&checkpoint).unwrap();
    assert!(
        !serde_json::to_string(&decoded_payload(&envelope["payload"]))
            .unwrap()
            .contains(synthetic_original)
    );
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    assert!(!store.list_runs_for_wire().unwrap()[0]
        .json_stringify()
        .contains(synthetic_original));
}

#[test]
fn canonical_state_is_snapshotted_exactly_without_output_masker_reinterpretation() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let original = "fixture-canonical-private-512793";
    store
        .append(
            "run_private",
            "run.started",
            &json!({
                "actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},
                "permissionSnapshot":[], "goal":format!("password={original}")
            }),
            &config.created_at,
        )
        .unwrap();
    let mut index = store.lock().unwrap();
    store.persist_state_snapshot(&mut index).unwrap();
    assert!(
        index.runs[0]
            .1
            .projection
            .json_stringify()
            .contains(original),
        "canonical state stays exact"
    );
    let cached =
        std::fs::read_to_string(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let envelope: Value = serde_json::from_str(&cached).unwrap();
    let restored = snapshot::restore(
        &envelope["payload"],
        &crate::store_archive::LegacyReader::new(),
    )
    .unwrap();
    assert!(
        restored.runs[0].1.projection.json_stringify()
            == index.runs[0].1.projection.json_stringify()
    );
}

#[test]
fn interned_lone_utf16_strings_keep_exact_wire_and_policy_after_restore() {
    let legacy = crate::store_archive::LegacyReader::new();
    let event = legacy.decode_raw(r#"{"v":1,"runId":"run_lone","seq":1,"ts":"2026-11-05T10:00:00.000Z","kind":"run.started","payloadV":1,"payload":{"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[],"goal":"hello\ud800world"}}"#).unwrap();
    let index = build_index(vec![event], &legacy.shadows().unwrap()).unwrap();
    let expected = index.runs[0].1.projection.json_stringify();
    assert!(expected.contains("\\ud800"));
    let payload = encoded_payload(snapshot::payload(&index, &legacy).unwrap());
    let restored = snapshot::restore(&payload, &crate::store_archive::LegacyReader::new()).unwrap();
    assert!(restored.runs[0].1.projection.json_stringify() == expected);
    assert_eq!(
        restored.runs[0].1.policy_opaque,
        index.runs[0].1.policy_opaque
    );
    assert!(restored.runs[0].1.projection.try_value().is_err());
}

#[test]
fn opaque_policy_strings_remain_read_only_in_restored_state() {
    let legacy = crate::store_archive::LegacyReader::new();
    let event = legacy.decode_raw(r#"{"v":1,"runId":"run_policy","seq":1,"ts":"2026-11-05T10:00:00.000Z","kind":"run.started","payloadV":1,"payload":{"actor":{"id":"fixture\ud800","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[],"goal":"fixture"}}"#).unwrap();
    let index = build_index(vec![event], &legacy.shadows().unwrap()).unwrap();
    assert!(index.runs[0].1.policy_opaque);
    let payload = encoded_payload(snapshot::payload(&index, &legacy).unwrap());
    let restored = snapshot::restore(&payload, &crate::store_archive::LegacyReader::new()).unwrap();
    assert!(restored.runs[0].1.policy_opaque);
    assert!(restored.runs[0].1.projection.assert_policy_known().is_err());
    assert!(restored.runs[0]
        .1
        .projection
        .json_stringify()
        .contains("\\ud800"));
}

#[test]
fn snapshot_old_utf16_shadows_and_new_tail_reintern_without_literal_handle_aliases() {
    let base_raw = r#"{"v":1,"runId":"run_shadows","seq":1,"ts":"2026-11-05T10:00:00.000Z","kind":"run.started","payloadV":1,"payload":{"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[],"goal":"old\ud800tail"}}"#;
    let request_raw = r#"{"v":1,"runId":"run_shadows","seq":2,"ts":"2026-11-05T10:00:00.000Z","kind":"tool.requested","payloadV":1,"payload":{"toolCallId":"tool_shadows","capabilityId":"fixture.echo","providerId":"fixture","input":{}}}"#;
    let original = crate::store_archive::LegacyReader::new();
    let base = original.decode_raw(base_raw).unwrap();
    let old_handle = base["payload"]["goal"].as_str().unwrap().to_owned();
    let request = original.decode_raw(request_raw).unwrap();
    let index = build_index(vec![base, request], &original.shadows().unwrap()).unwrap();
    let payload = encoded_payload(snapshot::payload(&index, &original).unwrap());

    let new_surrogate_raw = r#"{"v":1,"runId":"run_shadows","seq":3,"ts":"2026-11-05T10:00:00.000Z","kind":"tool.stdout","payloadV":1,"payload":{"toolCallId":"tool_shadows","chunk":"new\udc00tail"}}"#;
    let literal_raw = serde_json::to_string(&json!({"v":1,"runId":"run_shadows","seq":4,
        "ts":"2026-11-05T10:00:00.000Z","kind":"tool.stdout","payloadV":1,
        "payload":{"toolCallId":"tool_shadows","chunk":old_handle}}))
    .unwrap();
    // This is C's actual opening order: decode tail first, then rehydrate the
    // snapshot into the same fresh table, then fold those exact tail Values.
    let reopened = crate::store_archive::LegacyReader::new();
    let tail = vec![
        reopened.decode_raw(new_surrogate_raw).unwrap(),
        reopened.decode_raw(&literal_raw).unwrap(),
    ];
    let mut restored = snapshot::restore(&payload, &reopened).unwrap();
    replay_tail(&mut restored, tail, &reopened.shadows().unwrap()).unwrap();

    let full = crate::store_archive::LegacyReader::new();
    let events = [
        base_raw,
        request_raw,
        new_surrogate_raw,
        literal_raw.as_str(),
    ]
    .iter()
    .map(|raw| full.decode_raw(raw).unwrap())
    .collect();
    let expected = build_index(events, &full.shadows().unwrap()).unwrap();
    let encoded = restored.runs[0].1.projection.json_stringify();
    assert!(
        encoded == expected.runs[0].1.projection.json_stringify(),
        "snapshot+tail must match a fresh complete replay byte for byte"
    );
    assert!(encoded.contains("\\ud800") && encoded.contains("\\udc00"));
    assert_eq!(restored.runs[0].1.event_count, 4);
    let tools = &restored.runs[0].1.projection.logic_view()["toolCalls"];
    assert_eq!(
        tools[0]["stdout"][1], old_handle,
        "literal previous handle remains ordinary text"
    );
    assert_eq!(
        restored.runs[0].1.validation.verdict(),
        expected.runs[0].1.validation.verdict()
    );
}

#[test]
fn cancelled_verification_is_reported_and_revokes_cached_reads() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    store.cancel_background_verification();
    assert!(store.list_runs().is_err());
    assert!(RuntimeStore::open_for_desktop(store.config.clone()).is_err());
    assert!(RuntimeStore::open(store.config.clone()).is_err());
    let truth = store.runtime_truth().unwrap();
    assert_eq!(truth["verification"]["verified"], false);
    assert_eq!(truth["verification"]["state"], "cancelled");
    assert_eq!(
        truth["verification"]["reason"],
        "journal_verification_cancelled"
    );
}

#[test]
fn shutdown_drain_accepts_pending_or_cancelled_read_only_open_without_new_mutations() {
    for cancel in [false, true] {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
        seed(&store);
        checkpoint(&store);
        drop(store);
        let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
        if cancel {
            store.cancel_background_verification();
        }
        let before = std::fs::read(config.root_dir.join("events.jsonl")).unwrap();
        store.drain_for_shutdown().unwrap();
        assert!(RuntimeStore::open_for_desktop(store.config.clone()).is_err());
        assert!(std::fs::read(config.root_dir.join("events.jsonl")).unwrap() == before);
        drop(store);
        let store = RuntimeStore::open_for_desktop(config).unwrap();
        verify(&store);
        assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
    }
}

#[test]
fn shutdown_drain_reports_unknown_commit_after_draining_instead_of_authorizing_exit() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let event = json!({"v":1,"runId":"run_fixture","seq":2,"ts":config.created_at,
        "kind":"run.checkpointed","payloadV":1,"payload":{"lostAcknowledgment":true}});
    match store
        .writer
        .as_ref()
        .unwrap()
        .append(event, config.created_at.clone())
    {
        Admission::Admitted(ticket) => drop(ticket),
        _ => panic!("fixture must be admitted"),
    }
    assert!(store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({"stale":true}),
            &config.created_at
        )
        .is_err());
    assert!(
        store.drain_for_shutdown().is_err(),
        "uncertain committed state cannot authorize process exit"
    );
    assert!(
        store.drain_for_shutdown().is_err(),
        "retry cannot erase the earlier uncertainty"
    );
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 2);
}

#[test]
fn failure_in_background_revokes_snapshot_reads_and_authority() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert!(store.list_runs().is_ok());
    // Modify only the already checkpointed prefix, preserving its byte length.
    let path = config.root_dir.join("events.jsonl");
    let mut bytes = std::fs::read(&path).unwrap();
    let at = bytes
        .windows(b"fixture-root".len())
        .position(|w| w == b"fixture-root")
        .unwrap();
    bytes[at] = b'X';
    std::fs::write(path, bytes).unwrap();
    store.start_background_verification().unwrap();
    for _ in 0..500 {
        if matches!(
            store.writer.as_ref().unwrap().verification_status(),
            codevalanche_agent_durable_writer::VerificationStatus::Failed(_)
        ) {
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(store.list_runs().is_err());
    assert!(store.head_sequence("run_fixture").is_err());
    let truth = store.runtime_truth().unwrap();
    assert_eq!(truth["verification"]["verified"], false);
    assert_eq!(truth["verification"]["state"], "failed");
    assert_ne!(
        truth["verification"]["reason"],
        "journal_full_verification_pending"
    );
    assert!(store.allocate_id("run").is_err());
    assert!(store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({}),
            &config.created_at
        )
        .is_err());
}

#[test]
fn project_control_state_is_available_at_boot_and_domain_cursor_survives_reopen() {
    use codevalanche_projects_lead::journal::{ControlAppend, ControlJournal};
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let scope = json!({"tenantId":"fixture-tenant","principalId":"fixture-principal","projectId":"fixture-project"});
    let make_request = |id: &str, revision, term| ControlAppend {
        operation_id: id.into(),
        expected_revision: revision,
        expected_controller_term: term,
        controller_term: None,
        data: json!({"kind":"native_notice.recorded","noticeId":id})
            .as_object()
            .unwrap()
            .clone(),
        lease_grant: None,
    };
    let control = ControlJournal::new(store.as_ref(), &scope).unwrap();
    control
        .append(
            &make_request("operation_fixture_a", 0, 0),
            &config.created_at,
        )
        .unwrap();
    let stream_id = control.stream_id().to_owned();
    let expected = control.read().unwrap();
    let assert_event_count = |store: &RuntimeStore| {
        let count = snapshot::event_count(&store.lock().unwrap());
        assert_eq!(
            count,
            store.last_committed_head().unwrap().document()["eventCount"]
                .as_u64()
                .unwrap()
        );
        assert!(
            count > store.head_sequence("run_fixture").unwrap(),
            "control events also count"
        );
    };
    assert_event_count(&store);
    checkpoint(&store);
    drop(control);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(
        store.project_control_streams().unwrap(),
        vec![stream_id.clone()]
    );
    assert_eq!(store.list_runs().unwrap().len(), 1);
    let control = ControlJournal::new(store.as_ref(), &scope).unwrap();
    assert_eq!(control.read().unwrap(), expected);
    assert!(store
        .prepare_project_control_lease_takeover(&stream_id, &config.created_at)
        .is_err());
    assert!(control
        .append(
            &make_request("operation_fixture_b", 1, 1),
            &config.created_at
        )
        .is_err());
    verify(&store);
    assert_event_count(&store);
    control
        .append(
            &make_request("operation_fixture_b", 1, 1),
            &config.created_at,
        )
        .unwrap();
    assert_eq!(control.read().unwrap().len(), 2);
    let mut duplicate = store.list_project_control(&stream_id).unwrap()[1].clone();
    duplicate["seq"] = json!(3);
    duplicate["payload"]["revision"] = json!(3);
    duplicate["payload"]["expectedRevision"] = json!(2);
    assert!(
        store.append_project_control(&duplicate).is_err(),
        "snapshot must retain seen operation identities"
    );
    assert_event_count(&store);
}

/// Speed audit item 7 (2026-11-08): the state is fixed under the store lock,
/// and compressing, authenticating and writing it happens after the lock is
/// released, so agents keep appending meanwhile.
#[test]
fn viteza_the_state_is_fixed_under_the_lock_and_written_after_it_is_released() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let pending = {
        let mut index = store.lock().unwrap();
        store.begin_state_snapshot(&mut index).unwrap()
    };
    // The store is free while the snapshot is pending: an agent appends.
    store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({"while":"pending"}),
            &config.created_at,
        )
        .unwrap();
    assert_eq!(store.lock().unwrap().snapshot_status, "writing");
    store.finish_state_snapshot(pending);
    assert_eq!(store.lock().unwrap().snapshot_status, "written");
    let bytes = std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let envelope: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        envelope["payload"]["eventCount"], 1,
        "the state taken under the lock, not the later one"
    );
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    drop(store);

    let store = RuntimeStore::open_for_desktop(config).unwrap();
    assert_eq!(
        store.list_runs_for_wire().unwrap()[0].json_stringify(),
        expected
    );
    let index = store.lock().unwrap();
    let run = &index.runs[0].1;
    assert_eq!(run.event_count, 2);
    assert_eq!(
        run.events.len(),
        1,
        "the snapshot was restored and only the newer event replayed"
    );
    assert!(!run.history_loaded);
}

#[test]
fn viteza_a_snapshot_begun_earlier_never_replaces_one_begun_later() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let early = {
        let mut index = store.lock().unwrap();
        store.begin_state_snapshot(&mut index).unwrap()
    };
    store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({"later":true}),
            &config.created_at,
        )
        .unwrap();
    let late = {
        let mut index = store.lock().unwrap();
        store.begin_state_snapshot(&mut index).unwrap()
    };
    store.finish_state_snapshot(late);
    store.finish_state_snapshot(early);
    let bytes = std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let envelope: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(envelope["payload"]["eventCount"], 2);
    assert_eq!(store.lock().unwrap().snapshot_status, "written");
}

#[test]
fn viteza_each_snapshot_leaves_one_trace_line_with_its_real_cost() {
    static LINES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    crate::runtime::run_trace::install(Arc::new(|line: &str| {
        LINES.lock().unwrap().push(line.to_owned())
    }));
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    seed(&store);
    checkpoint(&store);
    let lines = LINES.lock().unwrap();
    let traced: Vec<Value> = lines
        .iter()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|row| row["step"] == "store.state_snapshot" && row["status"] == "written")
        .collect();
    let row = traced.last().expect("a written snapshot is traced");
    assert_eq!(row["runId"], "runtime-store");
    assert_eq!(row["outcome"], "ok");
    for field in [
        "lockedMs",
        "totalMs",
        "rawBytes",
        "compressedBytes",
        "eventCount",
    ] {
        assert!(row[field].is_u64(), "{field} in {row}");
    }
    assert!(row["totalMs"].as_u64() >= row["lockedMs"].as_u64());
    drop(lines);
    // Reopened, the desktop store waits for its background verifier: each
    // append past the interval asks again and is refused, without a line.
    let config = store.config.clone();
    drop(store);
    let pending = RuntimeStore::open_for_desktop(config).unwrap();
    let mut index = pending.lock().unwrap();
    for _ in 0..3 {
        assert!(pending.persist_state_snapshot(&mut index).is_err());
    }
    assert_eq!(index.snapshot_status, "verification_unavailable");
    assert!(!LINES.lock().unwrap().iter().any(|line| {
        serde_json::from_str::<Value>(line)
            .is_ok_and(|row| row["status"] == "verification_unavailable")
    }));
}

// Speed audit item 4 (2026-11-08): the boot record names what each step of
// opening the store cost.
#[test]
fn viteza_the_opening_names_what_each_step_cost() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(store.opening_cost()["path"], "replay");
    seed(&store);
    checkpoint(&store);
    store
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({"tail": true}),
            &config.created_at,
        )
        .unwrap();
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let cost = store.opening_cost();
    assert_eq!(cost["path"], "snapshot", "{cost}");
    assert_eq!(cost["tailEvents"], 1, "{cost}");
    assert!(cost["rebuildMs"].is_null(), "{cost}");
    assert!(cost["rawBytes"].as_u64().unwrap() > 0, "{cost}");
    let steps: u64 = ["readMs", "openMs", "restoreMs", "tailMs"]
        .iter()
        .map(|field| {
            cost[*field]
                .as_u64()
                .unwrap_or_else(|| panic!("{field} in {cost}"))
        })
        .sum();
    assert!(cost["totalMs"].as_u64().unwrap() >= steps, "{cost}");
    assert_eq!(
        cost.as_object().unwrap().len(),
        10,
        "fixed fields only: {cost}"
    );
    drop(store);
    // A snapshot file that is not one: every event is replayed.
    std::fs::write(config.root_dir.join("events.state-snapshot.json"), b"{}").unwrap();
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    let cost = store.opening_cost();
    assert_eq!(cost["path"], "replay", "{cost}");
    assert_eq!(cost["tailEvents"], 2, "{cost}");
}

/// Owner, 8 Nov 2026 (1.1.36 at 4 GB): the desktop opened at 0.6 GB from its
/// snapshot, then opening ONE old run loaded every run's history (2.4 GB on a
/// 331 MB journal) and kept it. Now one read holds the asked run and the most
/// recent runs only, and the all-events read for checkpoint receipts holds
/// nothing.
#[test]
fn holding_a_mix_of_resident_unknown_and_cold_ids_loads_only_requested_history() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    for id in ["run_a", "run_b", "run_c"] {
        store.append(id, "run.started", &json!({
            "actor":{"id":"fixture","kind":"local_user"},
            "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
            "permissionSnapshot":[], "goal":id
        }), &config.created_at).unwrap();
    }
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let held = || store.lock().unwrap().runs.iter().filter(|(_,r)| r.history_loaded)
        .map(|(id,_)| id.clone()).collect::<Vec<_>>();
    assert!(store.read_run_for_wire("missing").unwrap().is_empty());
    assert!(held().is_empty());
    store.hold_runs(&["run_b".to_owned()].into()).unwrap();
    assert_eq!(held(), ["run_b"]);
    let ids = ["run_c".to_owned(), "missing".to_owned(), "run_b".to_owned()].into();
    for _ in 0..2 {
        store.hold_runs(&ids).unwrap();
        assert_eq!(store.read_run("run_c").unwrap()[0]["runId"], "run_c");
        assert_eq!(held(), ["run_b", "run_c"]);
    }
}

#[test]
fn reading_one_old_run_holds_it_and_the_recent_runs_only_and_receipts_hold_nothing() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let recent = (0..=snapshot::RECENT_RUNS_HELD).map(|i| format!("run_recent_{i}")).collect::<Vec<_>>();
    for id in &recent {
        let started = json!({
            "actor":{"id":"fixture","kind":"local_user"},
            "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
            "permissionSnapshot":[], "goal":id
        });
        store.append(id, "run.started", &started, &config.created_at).unwrap();
    }
    checkpoint(&store);
    drop(store);

    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let held = |store: &RuntimeStore| {
        let index = store.lock().unwrap();
        index.runs.iter().filter(|(_, run)| run.history_loaded).map(|(id, _)| id.clone()).collect::<Vec<_>>()
    };
    assert!(held(&store).is_empty(), "{:?}", held(&store));

    assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
    let after_one = held(&store);
    assert_eq!(after_one.len(), 1 + snapshot::RECENT_RUNS_HELD, "{after_one:?}");
    assert!(after_one.contains(&"run_fixture".to_owned()));
    assert!(!after_one.contains(&recent[0]), "the oldest of the others stays on disk");

    let all = store.list_all_events_for_wire().unwrap();
    assert_eq!(all.len(), 2 + snapshot::RECENT_RUNS_HELD);
    assert_eq!(all[0].try_value().unwrap()["runId"], "run_fixture", "runs in first-seen order");
    assert_eq!(all[1].try_value().unwrap()["runId"], recent[0].as_str());
    assert_eq!(held(&store), after_one, "a receipt read pins nothing");

    assert_eq!(store.read_run(&recent[0]).unwrap().len(), 1);
    assert_eq!(held(&store).len(), 2 + snapshot::RECENT_RUNS_HELD);
    assert_eq!(store.list_all_events_for_wire().unwrap().len(), 2 + snapshot::RECENT_RUNS_HELD);
}

/// Owner, 8 Nov 2026: after a compaction swap the index is rebuilt from a walk
/// of every event; that walk must not leave every run's history in memory.
#[test]
fn a_compaction_rebuild_keeps_held_only_what_was_held() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let other = json!({
        "actor":{"id":"fixture","kind":"local_user"},
        "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
        "permissionSnapshot":[], "goal":"other"
    });
    store.append("run_other", "run.started", &other, &config.created_at).unwrap();
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let held = |store: &RuntimeStore| {
        let index = store.lock().unwrap();
        index.runs.iter().map(|(id, run)| (id.clone(), run.history_loaded, run.events.len())).collect::<Vec<_>>()
    };
    // Held: nothing yet. A swap that changed the files re-walks them all.
    let ((), verdict) = store.compaction_swap(|_| ((), true)).unwrap();
    assert_eq!(verdict, Some(Ok(())));
    assert!(held(&store).iter().all(|(_, loaded, n)| !loaded && *n == 0), "{:?}", held(&store));
    // Still whole on demand, and appends after the rebuild still count.
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
    store.append("run_other", "run.checkpointed", &json!({"n":2}), &store.config.created_at).unwrap();
    let ((), verdict) = store.compaction_swap(|_| ((), true)).unwrap();
    assert_eq!(verdict, Some(Ok(())));
    let after = held(&store);
    // Opening one run held it and the recent ones; they stay held, whole.
    assert_eq!(after, [("run_fixture".to_owned(), true, 1), ("run_other".to_owned(), true, 2)]);
    assert_eq!(store.read_run("run_other").unwrap().len(), 2);
    assert_eq!(store.list_all_events_for_wire().unwrap().len(), 3);
}

/// Owner, 8 Nov 2026: a project checkpoint's receipts read only the runs that
/// may reference its workspace, keep nothing, and answer exactly what the
/// projection over every event answers.
#[test]
fn checkpoint_receipts_read_only_their_workspace_and_match_the_full_projection() {
    use crate::runtime::checkpoint_receipts::{checkpoint_receipts, project};
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    for (id, root) in [("run_a", "local:C:/ws/a"), ("run_b", "local:C:/ws/b"), ("run_c", "")] {
        let started = json!({
            "actor":{"id":"fixture","kind":"local_user"},
            "workspace":{"id":"workspace_fixture","rootRef":root},
            "permissionSnapshot":[], "goal":id
        });
        store.append(id, "run.started", &started, &config.created_at).unwrap();
        store.append(id, "budget.updated", &json!({"entries":[]}), &config.created_at).unwrap();
    }
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let all = store.list_all_events_for_wire().unwrap().iter().map(|e| e.try_value().unwrap()).collect::<Vec<_>>();
    assert_eq!(all.len(), 6);
    let truth = store.runtime_truth().unwrap();
    for root in [r"C:\ws\a", "C:/WS/b", r"C:\elsewhere"] {
        let read = checkpoint_receipts(&store, root).unwrap().to_value();
        assert_eq!(read, project(root, &all, Some(&truth)).unwrap().to_value(), "{root}");
    }
    let picked = store
        .list_events_for_wire_where(|summary, _| summary["workspaceRootRef"] == "local:C:/ws/a")
        .unwrap();
    assert_eq!(picked.len(), 2);
    assert!(store.lock().unwrap().runs.iter().all(|(_, run)| !run.history_loaded), "nothing is pinned");
}

/// Owner, 9 Nov 2026 (1.1.37 still 2.9 GB on a 359 MB journal): the run
/// history's first read collected every run's events before using any, a
/// ~2.4 GB peak Windows kept. Each run is now handed over the moment its last
/// event is read, with exactly the events a single-run read returns, and
/// nothing is pinned.
#[test]
fn a_history_fold_hands_each_run_over_when_complete_and_pins_nothing() {
    use std::sync::{Arc, Mutex};
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let started = |id: &str| json!({
        "actor":{"id":"fixture","kind":"local_user"},
        "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
        "permissionSnapshot":[], "goal":id
    });
    let at = config.created_at.clone();
    store.append("run_a", "run.started", &started("run_a"), &at).unwrap();
    store.append("run_b", "run.started", &started("run_b"), &at).unwrap();
    store.append("run_a", "budget.updated", &json!({"entries":[]}), &at).unwrap();
    store.append("run_c", "run.started", &started("run_c"), &at).unwrap();
    store.append("run_b", "budget.updated", &json!({"entries":[]}), &at).unwrap();
    store.append("run_a", "budget.updated", &json!({"entries":[1]}), &at).unwrap();
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let ids = ["run_a", "run_b", "run_c", "run_unknown"].map(str::to_owned).into_iter().collect();
    let order = Arc::new(Mutex::new(Vec::new()));
    let seen = order.clone();
    let folded = store
        .fold_runs_for_wire(&ids, move |id, events| {
            seen.lock().unwrap().push(id.to_owned());
            events.iter().map(|e| e.try_value().unwrap()).collect::<Vec<_>>()
        })
        .unwrap();
    assert_eq!(*order.lock().unwrap(), ["run_c", "run_b", "run_a"], "each run as soon as it is complete");
    assert_eq!(folded.len(), 3, "an unknown name is left out");
    assert!(store.lock().unwrap().runs.iter().all(|(_, run)| !run.history_loaded), "nothing is pinned");
    for id in ["run_a", "run_b", "run_c"] {
        let single = store.read_run_for_wire(id).unwrap().iter().map(|e| e.try_value().unwrap()).collect::<Vec<_>>();
        assert_eq!(folded[id], single, "{id}");
    }
    // A run whose history is held is folded from memory, the same events.
    let again = store.fold_runs_for_wire(&ids, |_, events| events.len()).unwrap();
    assert_eq!((again["run_a"], again["run_b"], again["run_c"]), (3, 2, 1));
}

/// Owner, 9 Nov 2026 (1.1.40): the first list after a restart folded every
/// run on the writer's thread with the store held (18.8 s, nothing moved).
/// After the verification walk the lines are read on the asking thread, the
/// store free, and the folds are the same.
#[test]
fn a_history_fold_after_verification_reads_off_the_writer_with_the_store_free() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let started = |id: &str| json!({
        "actor":{"id":"fixture","kind":"local_user"},
        "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
        "permissionSnapshot":[], "goal":id
    });
    let at = config.created_at.clone();
    store.append("run_a", "run.started", &started("run_a"), &at).unwrap();
    store.append("run_b", "run.started", &started("run_b"), &at).unwrap();
    store.append("run_a", "budget.updated", &json!({"entries":[]}), &at).unwrap();
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let ids = ["run_a", "run_b"].map(str::to_owned).into_iter().collect();
    let asking = std::thread::current().id();
    let folded = store
        .fold_runs_for_wire(&ids, move |_, events| {
            assert_eq!(std::thread::current().id(), asking, "read on the asking thread");
            events.iter().map(|e| e.try_value().unwrap()).collect::<Vec<_>>()
        })
        .unwrap();
    for id in ["run_a", "run_b"] {
        let single = store.read_run_for_wire(id).unwrap().iter().map(|e| e.try_value().unwrap()).collect::<Vec<_>>();
        assert_eq!(folded[id], single, "{id}");
    }
}

/// Owner, 9 Nov 2026 (1.1.39: 0.7 -> 2.8 GB in the 20 s after boot): the
/// startup sweeps learned which runs ended, and a start which runs were
/// admitted, by reading every run's history. Both come from what the index
/// already holds or one walk now, equal to what the histories say, and
/// nothing is pinned.
#[test]
fn ended_runs_and_first_events_come_without_pinning_any_history() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let at = config.created_at.clone();
    for id in ["run_a", "run_b", "run_c"] {
        let started = json!({
            "actor":{"id":"fixture","kind":"local_user"},
            "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
            "permissionSnapshot":[], "goal":id, "admissionRequestId": format!("admit_{id}")
        });
        store.append(id, "run.started", &started, &at).unwrap();
    }
    store.append("run_a", "run.finished", &json!({}), &at).unwrap();
    store.append("run_c", "run.failed", &json!({"error":"fixture"}), &at).unwrap();
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let pinned = |store: &RuntimeStore| store.lock().unwrap().runs.iter().filter(|(_, r)| r.history_loaded).count();

    let ended = store.ended_run_ids().unwrap();
    assert_eq!(ended, ["run_a", "run_c"].map(str::to_owned).into_iter().collect());
    let firsts = store.first_events_for_wire().unwrap();
    assert_eq!(firsts.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["run_a", "run_b", "run_c"]);
    assert_eq!(pinned(&store), 0, "neither read pins a history");
    for (id, first) in &firsts {
        let history = store.read_run_for_wire(id).unwrap();
        assert_eq!(first.try_value().unwrap(), history[0].try_value().unwrap(), "{id}");
        assert_eq!(ended.contains(id), history.iter().any(|e| e.try_value().unwrap()["kind"] != "run.started"), "{id}");
    }
    assert_eq!(
        firsts.iter().map(|(_, f)| f.try_value().unwrap()["payload"]["admissionRequestId"].clone()).collect::<Vec<_>>(),
        [json!("admit_run_a"), json!("admit_run_b"), json!("admit_run_c")]
    );
    // Asked again, the answer comes from what was kept.
    assert_eq!(store.first_events_for_wire().unwrap().len(), 3);
}

/// n10 H2 (step 3, test n10_h2_05 in part): the file written as a stream
/// holds, byte for byte, the state the whole-payload write held for the same
/// head (same schema, count, codec and raw size; its compressed data inflates
/// to exactly the same JSON), its proof verifies, and the unchanged reader
/// restores from it. Nothing migrates. The compressed bytes themselves may
/// differ: zlib's blocks depend on how its input arrives.
#[test]
fn n10_h2_05a_the_streamed_snapshot_holds_exactly_the_whole_write() {
    use base64::Engine as _;
    use std::io::Read as _;
    let (_tmp, config) = fixture();
    let root = config.root_dir.clone();
    let store = RuntimeStore::open(config.clone()).unwrap();
    for i in 0..40 {
        store
            .append(
                &format!("run_stream_{i}"),
                "run.started",
                &json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
                    "permissionSnapshot":[],"goal":format!("goal {i} \"quoted\" \\ and ünïcode")}),
                &store.config.created_at,
            )
            .unwrap();
    }
    checkpoint(&store);
    let streamed: Value = serde_json::from_slice(&std::fs::read(root.join("events.state-snapshot.json")).unwrap()).unwrap();
    // The whole-payload write of the same state at the same head.
    let whole = {
        let mut index = store.lock().unwrap();
        let pending = store.begin_state_snapshot(&mut index).unwrap();
        let snapshot::PendingSnapshot { parts, ticket, .. } = pending;
        let payload = encoded_payload(parts.assemble_for_tests());
        store
            .writer
            .as_ref()
            .unwrap()
            .exclusive(move |journal| journal.seal_state_snapshot(ticket, payload))
            .unwrap()
            .unwrap()
    };
    let inflate = |envelope: &Value| {
        let data = base64::engine::general_purpose::STANDARD.decode(envelope["payload"]["data"].as_str().unwrap()).unwrap();
        let mut raw = Vec::new();
        flate2::read::ZlibDecoder::new(&data[..]).read_to_end(&mut raw).unwrap();
        raw
    };
    for field in ["schema", "eventCount", "codec", "rawBytes"] {
        assert_eq!(streamed["payload"][field], whole["payload"][field], "{field}");
    }
    let raw = inflate(&streamed);
    assert_eq!(raw.len() as u64, streamed["payload"]["rawBytes"].as_u64().unwrap());
    assert!(raw == inflate(&whole), "the streamed state differs from the whole write");
    assert_eq!(
        streamed["payload"]["compressedBytes"].as_u64().unwrap(),
        base64::engine::general_purpose::STANDARD.decode(streamed["payload"]["data"].as_str().unwrap()).unwrap().len() as u64
    );
    // Its proof is the writer's own seal over exactly these payload bytes.
    let resealed = {
        let payload = streamed["payload"].clone();
        let mut index = store.lock().unwrap();
        let pending = store.begin_state_snapshot(&mut index).unwrap();
        store.writer.as_ref().unwrap().exclusive(move |journal| journal.seal_state_snapshot(pending.ticket, payload)).unwrap().unwrap()
    };
    assert_eq!(resealed["proof"], streamed["proof"], "the streamed hash is the hash of the whole payload");
    store.drain_for_shutdown().unwrap();
    drop(store);
    // The unchanged reader restores from the file the stream wrote.
    std::fs::write(root.join("events.state-snapshot.json"), serde_json::to_vec(&streamed).unwrap()).unwrap();
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    assert_eq!(store.runtime_truth().unwrap()["verification"]["verified"], false, "opened from the snapshot, not replayed");
    assert_eq!(store.list_runs().unwrap().len(), 40);
    assert!(store.lock().unwrap().runs.iter().all(|(_, run)| run.events.is_empty()), "no event replayed into memory");
}
#[cfg(windows)]
#[path = "../tests/support/journal_cost.rs"]
mod reopen_cost;

#[test]
fn verified_reopen_reuses_only_a_valid_current_snapshot() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open(config.clone()).unwrap();
    seed(&store);
    checkpoint(&store);
    drop(store);

    let path = config.root_dir.join("events.state-snapshot.json");
    let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(946_684_800);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(old)
        .unwrap();
    let original = std::fs::read(&path).unwrap();
    let modified = || std::fs::metadata(&path).unwrap().modified().unwrap();

    #[cfg(windows)]
    let before = reopen_cost::Cost::get().unwrap();
    let current = RuntimeStore::open(config.clone()).unwrap();
    #[cfg(windows)]
    println!(
        "F8_SNAPSHOT unchanged snapshot_bytes={} process={}",
        original.len(),
        reopen_cost::Cost::get().unwrap().since(&before)
    );
    let reused = modified() == old;
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert_eq!(
        current.runtime_truth().unwrap()["verification"]["verified"],
        true
    );
    assert_eq!(current.read_run_full("run_fixture").unwrap().len(), 1);
    current
        .append(
            "run_fixture",
            "run.checkpointed",
            &json!({}),
            &config.created_at,
        )
        .unwrap();
    drop(current);

    let updated = RuntimeStore::open(config.clone()).unwrap();
    assert_eq!(updated.read_run_full("run_fixture").unwrap().len(), 2);
    let fresh: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        fresh["proof"]["head"],
        updated.last_committed_head().unwrap().document().clone()
    );
    let mut invalid = updated
        .compaction_exclusive(|j| {
            j.sign_state_snapshot(
                json!({"schema": "codevalanche-runtime-state@1", "eventCount": 2}),
            )
        })
        .unwrap()
        .unwrap();
    drop(updated);

    for signed in [true, false] {
        if !signed {
            invalid["proof"]["mac"] = json!("invalid");
        }
        std::fs::write(&path, serde_json::to_vec(&invalid).unwrap()).unwrap();
        let recovered = RuntimeStore::open(config.clone()).unwrap();
        assert_eq!(
            recovered.runtime_truth().unwrap()["verification"]["verified"],
            true
        );
        assert_eq!(recovered.read_run_full("run_fixture").unwrap().len(), 2);
        let repaired: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_ne!(repaired, invalid);
        assert_eq!(repaired["proof"]["head"], fresh["proof"]["head"]);
    }
    assert!(
        reused,
        "opening a valid, current snapshot replaced its file"
    );
}

/// 28 Nov 2026: 1.1.77.2 died in `rust_oom` under the archive sweep, which
/// read four fields of every run through `list_runs`, a deep copy of every
/// run's whole state. `for_each_listed_run_state` lends the same runs, in the
/// same order, and copies none.
#[test]
fn listed_run_states_are_lent_not_copied() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open(config).unwrap();
    seed(&store);
    let listed = store.list_runs().unwrap();
    crate::projection_wire::TRY_VALUE_COPIES.with(|copies| copies.set(0));
    let mut lent = Vec::new();
    store.for_each_listed_run_state(|state| lent.push(state["workspace"]["id"].clone())).unwrap();
    assert_eq!(crate::projection_wire::TRY_VALUE_COPIES.with(|copies| copies.get()), 0, "no run state copied");
    assert_eq!(lent, listed.iter().map(|state| state["workspace"]["id"].clone()).collect::<Vec<_>>());
    assert_eq!(lent, vec![json!("workspace_fixture")]);
}

#[test]
fn terminal_details_are_dormant_until_the_run_is_requested() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    assert!(expected.len() > 200_000);
    checkpoint(&store);
    drop(store);
    for _ in 0..2 {
        let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
        verify(&store);
        let resident = || {
            let index = store.lock().unwrap();
            let run = &index.runs[0].1;
            serde_json::to_vec(run.projection.logic_view()).unwrap().len()
        };
        let bytes = resident();
        eprintln!("resident JSON {bytes}, wire {}", expected.len());
        assert!(bytes < 8192, "resident JSON {bytes}");
        assert_eq!(store.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
        let mut n = 0;
        store.for_each_listed_run_state(|v| n = v["evidence"].as_array().unwrap().len()).unwrap();
        assert_eq!(n, 1);
        // The reader that needs only the header leaves the details packed; the
        // one that asks for this run by its status gets the whole state.
        let full = store.list_runs().unwrap().remove(0);
        for (status, whole) in [("finished", false), ("failed", true)] {
            let mut seen = Value::Null;
            store.for_each_listed_run_state_where(|header| header["status"] == status, |v| seen = v.clone()).unwrap();
            assert_eq!(seen == full, whole, "{status}");
            assert_eq!(seen["toolCalls"].is_array(), whole, "{status}");
            for key in ["runId", "status", "actor", "workspace"] {
                assert_eq!(seen[key], full[key], "{key}");
            }
        }
        assert!(resident() < 8192);
        let wire = store.projection_through("run_fixture", 6).unwrap().unwrap();
        assert_eq!(wire.json_stringify(), expected);
        checkpoint(&store);
        assert!(resident() < 8192);
    }
}

/// The live journal as a pass that rewrote `rewritten` would have staged it.
fn staged_live(store: &RuntimeStore, config: &JournalConfig, rewritten: &[&str]) -> StagedReplay {
    let mut staged = store.stage_replay(rewritten.iter().map(|run| (*run).to_owned()).collect()).unwrap();
    for line in std::fs::read(config.root_dir.join("events.jsonl")).unwrap().split_inclusive(|c| *c == b'\n') {
        staged.push(line, serde_json::from_slice(line).unwrap()).unwrap();
    }
    staged.finish().unwrap();
    staged
}
/// Publishes it as the swap would, over files that did not move.
fn publish_live(store: &RuntimeStore, config: &JournalConfig, staged: StagedReplay, sha256: [u8; 32]) -> Published {
    let events = codevalanche_agent_durable_writer::FileVersion::read(&config.root_dir.join("events.jsonl")).unwrap();
    let ((), published) = store
        .publish_swap(move |journal| {
            let swap = VerifiedSwap { staged, head: journal.head().clone(), events, old_bytes: events.bytes(), sha256 };
            ((), Swapped::Verified(Box::new(swap)))
        })
        .unwrap();
    published.unwrap()
}

#[test]
fn staged_publication_refuses_a_different_replay_or_a_broken_signature() {
    for tamper_audit in [false, true] {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
        seed(&store);
        let staged = staged_live(&store, &config, &["run_fixture"]);
        let sha256 = if tamper_audit { staged.sha256() } else { [0; 32] };
        let published = publish_live(&store, &config, staged, sha256);
        assert!(matches!(published, Published::Check(_)), "the writer goes on from files it knows");
        // Served meanwhile, but never taken for verified.
        assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
        if tamper_audit {
            tamper(&config);
        }
        let error = store.finish_published(published).unwrap_err();
        if !tamper_audit {
            assert_eq!(error, "journal_staged_replay_mismatch");
        } else {
            assert!(error.contains("signature") || error.contains("mac"), "{error}");
        }
        assert!(store.run_summary_scopes().is_err());
    }
}

fn tamper(config: &JournalConfig) {
    let path = config.root_dir.join("events.audit.jsonl");
    let mut raw = std::fs::read(&path).unwrap();
    let at = raw.windows(7).position(|w| w == b"\"mac\":\"").unwrap() + 7;
    raw[at] = if raw[at] == b'a' { b'b' } else { b'a' };
    std::fs::write(path, raw).unwrap();
}

/// Files that moved since the writer vouched for them are walked before
/// anything is served from them, on the spot.
#[test]
fn staged_publication_walks_files_the_writer_does_not_know() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let staged = staged_live(&store, &config, &["run_fixture"]);
    let sha256 = staged.sha256();
    tamper(&config);
    let Published::Walked(Err(error)) = publish_live(&store, &config, staged, sha256) else { panic!("not walked") };
    assert!(error.contains("signature") || error.contains("mac"), "{error}");
    assert!(store.run_summary_scopes().is_err());
}

#[test]
fn staged_publication_keeps_what_was_loaded_or_added_since() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    verify(&store);
    let staged = staged_live(&store, &config, &["run_fixture"]);
    let sha256 = staged.sha256();
    // Another history was loaded since.
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 1);
    let published = publish_live(&store, &config, staged, sha256);
    assert!(matches!(published, Published::Check(_)));
    assert_eq!(store.finish_published(published), Ok(()));
    assert_eq!(store.list_all_events_for_wire().unwrap().len(), 1);
    // A staged run that moved on is not put back as it was.
    let staged = staged_live(&store, &config, &["run_fixture"]);
    let sha256 = staged.sha256();
    store.append("run_fixture", "run.checkpointed", &json!({"text": "later"}), &config.created_at).unwrap();
    let published = publish_live(&store, &config, staged, sha256);
    assert!(matches!(published, Published::Walked(Ok(()))));
    assert_eq!(store.read_run("run_fixture").unwrap().len(), 2);
}

/// Two whole indexes were held at once (624 MB on 200,000 events): a pass
/// stages only the runs it rewrote, and past a limit without their histories.
#[test]
fn a_staged_replay_that_would_keep_much_text_drops_the_histories() {
    for (rewritten, held) in [(true, true), (true, false), (false, true)] {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
        seed(&store);
        let line = |n: usize, kind: &str, payload: Value| {
            json!({"v":1,"runId":"run_big","seq":n,"kind":kind,"ts":config.created_at,"payload":payload})
        };
        let runs = if rewritten { vec!["run_big".to_owned()] } else { Vec::new() };
        let mut staged = store.stage_replay(runs.into_iter().collect()).unwrap();
        if held {
            staged.hold("run_big");
        }
        let started = json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"w","rootRef":"r"},"permissionSnapshot":[]});
        let mut events = vec![line(1, "run.started", started)];
        events.extend((2..6).map(|n| line(n, "run.checkpointed", json!({"text": "x".repeat(900_000)}))));
        for event in events {
            staged.push(event.to_string().as_bytes(), event.clone()).unwrap();
        }
        // Under the limit so far; the next event goes over it.
        assert_eq!(staged.holds_history("run_big"), rewritten && held);
        let next = line(6, "run.checkpointed", json!({"text": "y".repeat(900_000)}));
        staged.push(next.to_string().as_bytes(), next.clone()).unwrap();
        assert!(!staged.holds_history("run_big"), "rewritten {rewritten}, held {held}");
    }
}

#[test]
fn rebuilt_terminal_run_retains_only_the_header_after_an_archive_swap() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    assert!(expected.len() > 200_000);
    checkpoint(&store);
    let original = std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap();
    let ((), verdict) = store.compaction_swap(|_| ((), true)).unwrap();
    assert_eq!(verdict, Some(Ok(())));
    let resident = {
        let index = store.lock().unwrap();
        serde_json::to_vec(index.runs[0].1.projection.logic_view()).unwrap().len()
    };
    eprintln!("after swap resident={resident} wire={}", expected.len());
    assert!(resident < 8192);
    assert_eq!(store.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
    let bytes = std::fs::read(config.root_dir.join("events.state-snapshot.json")).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["payload"]["schema"], "codevalanche-runtime-state@3");
    assert_eq!(std::fs::read(config.root_dir.join("events.state-snapshot.before-v3.json")).unwrap(), original);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    assert_eq!(store.opening_cost()["path"], "snapshot");
    assert_eq!(store.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
}

fn seed_terminal_details(store: &RuntimeStore, config: &JournalConfig) {
    seed(store);
    let at = &config.created_at;
    let tool = json!({"toolCallId":"agent","capabilityId":"external_agent.run","providerId":"external-agent"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"test","selectedModelId":"synthetic"});
    request["cancelPolicy"] = json!("reversible");
    store.append("run_fixture", "tool.requested", &request, at).unwrap();
    store.append("run_fixture", "tool.started", &tool, at).unwrap();
    let mut evidence = tool.clone();
    evidence["kind"] = json!("stream_json");
    evidence["content"] = json!("details".repeat(32_768));
    store.append("run_fixture", "evidence.added", &evidence, at).unwrap();
    let mut failed = tool;
    failed["error"] = json!({"code":"fixture_error"});
    store.append("run_fixture", "tool.failed", &failed, at).unwrap();
    store.append("run_fixture", "run.failed", &json!({"error":"fixture"}), at).unwrap();
}

#[test]
fn pending_snapshot_cannot_drop_details_after_a_refused_append() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    verify(&store);
    // Re-encode the header as if its previous encoding were ineligible.
    let pending = {
        let mut index = store.lock().unwrap();
        index.runs[0].1.snapshot_part = None;
        store.begin_state_snapshot(&mut index).unwrap()
    };
    assert!(store.append("run_fixture", "run.started", &json!({}), &config.created_at).is_err());
    assert!(store.finish_state_snapshot(pending));
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    verify(&store);
    let actual = store.list_runs_for_wire().unwrap()[0].json_stringify();
    assert_eq!(actual.len(), expected.len());
    assert_eq!(actual, expected);
    assert!(serde_json::to_vec(store.lock().unwrap().runs[0].1.projection.logic_view()).unwrap().len() < 8192);
}

#[test]
fn pending_snapshot_completion_only_updates_the_order_it_captured() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    seed(&store);
    // A replacement may have the exact same event count. Even the status
    // of the second snapshot must stay separate until it has finished.
    let (older, newer) = {
        let mut index = store.lock().unwrap();
        let older = store.begin_state_snapshot(&mut index).unwrap();
        let newer = store.begin_state_snapshot(&mut index).unwrap();
        (older, newer)
    };
    assert!(store.finish_state_snapshot(older));
    {
        let index = store.lock().unwrap();
        assert_eq!(index.snapshot_status, "writing");
        assert!(index.runs[0].1.snapshot_part.is_none());
    }
    assert!(store.finish_state_snapshot(newer));
    let index = store.lock().unwrap();
    assert!(index.runs[0].1.snapshot_part.is_some());
    assert_eq!(index.snapshot_status, "written");
}

#[test]
fn signed_run_blocks_reuse_the_original_header_and_back_up_the_v2_file() {
    let (_tmp, config) = fixture();
    let path = config.root_dir.join("events.state-snapshot.json");
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    checkpoint(&store);
    let old = std::fs::read(&path).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&old).unwrap()["payload"]["schema"], "codevalanche-runtime-state@2");
    drop(store);
    for _ in 0..2 {
        let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
        verify(&store);
        assert_eq!(store.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
        let fresh = snapshot::parts(&store.lock().unwrap(), &store.legacy).unwrap().fresh_runs();
        assert_eq!(fresh, 0, "unchanged rows must not be encoded again");
        checkpoint(&store);
        let current: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(current["payload"]["schema"], "codevalanche-runtime-state@3");
        assert_eq!(std::fs::read(config.root_dir.join("events.state-snapshot.before-v3.json")).unwrap(), old);
        drop(store);
    }
    let mut broken: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    broken["payload"]["data"] = json!("dGFtcGVyZWQ=");
    std::fs::write(&path, serde_json::to_vec(&broken).unwrap()).unwrap();
    let rebuilt = RuntimeStore::open_for_desktop(config).unwrap();
    assert_ne!(rebuilt.opening_cost()["path"], "snapshot");
    assert_eq!(rebuilt.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
}

/// 1.1.85.2 lab (archive probe, Defect 2): a migrated journal whose v3 cache
/// could not be used (here: tampered; in the probe: bound to an older archive
/// ledger) is rebuilt from the verified log. That rebuild must write the v3
/// cache again. An old-format rewrite replaced the v3 file, no longer matched
/// the kept `before-v3` original, and every later v3 write was refused, so the
/// cache never recovered and each start paid the migration again.
#[test]
fn replayed_migrated_journal_keeps_a_v3_cache_that_later_snapshots_can_replace() {
    let (_tmp, config) = fixture();
    let path = config.root_dir.join("events.state-snapshot.json");
    let backup = config.root_dir.join("events.state-snapshot.before-v3.json");
    let schema = || serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap()["payload"]["schema"].clone();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    checkpoint(&store);
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    verify(&store);
    checkpoint(&store);
    drop(store);
    assert_eq!(schema(), "codevalanche-runtime-state@3");
    let original = std::fs::read(&backup).unwrap();
    let mut broken: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    broken["payload"]["data"] = json!("dGFtcGVyZWQ=");
    std::fs::write(&path, serde_json::to_vec(&broken).unwrap()).unwrap();
    let replayed = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_ne!(replayed.opening_cost()["path"], "snapshot");
    assert_eq!(replayed.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
    assert_eq!(schema(), "codevalanche-runtime-state@3", "the rebuilt cache must stay v3");
    drop(replayed);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(store.opening_cost()["path"], "snapshot");
    verify(&store);
    assert_eq!(store.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
    checkpoint(&store);
    assert_eq!(schema(), "codevalanche-runtime-state@3");
    assert_eq!(std::fs::read(&backup).unwrap(), original, "the old-format original is kept as it was");
}

/// Review of the Defect 2 fix: a profile already stuck by 1.1.85/1.1.85.1 keeps an
/// old-format cache that differs from its kept `before-v3` original, so every v3
/// write is refused (a safeguard left as it is). The rebuild at opening must then
/// write the old format as before, so the next start restores from the cache
/// instead of replaying the whole log at every start.
#[test]
fn a_stuck_old_format_cache_is_still_rewritten_so_the_next_start_restores() {
    let (_tmp, config) = fixture();
    let path = config.root_dir.join("events.state-snapshot.json");
    let backup = config.root_dir.join("events.state-snapshot.before-v3.json");
    let schema = || serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap()["payload"]["schema"].clone();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    checkpoint(&store);
    drop(store);
    assert_eq!(schema(), "codevalanche-runtime-state@2");
    let original = std::fs::read(&path).unwrap();
    std::fs::write(&backup, &original).unwrap();
    let mut stale: Value = serde_json::from_slice(&original).unwrap();
    stale["payload"]["data"] = json!("dGFtcGVyZWQ=");
    std::fs::write(&path, serde_json::to_vec(&stale).unwrap()).unwrap();
    let replayed = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_ne!(replayed.opening_cost()["path"], "snapshot");
    assert_eq!(replayed.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
    drop(replayed);
    assert_eq!(schema(), "codevalanche-runtime-state@2");
    assert_eq!(std::fs::read(&backup).unwrap(), original, "the kept original is never replaced");
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(store.opening_cost()["path"], "snapshot", "the second start must restore from the cache");
    verify(&store);
    assert_eq!(store.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
}

/// 1.1.85.2 lab (archive probe, stuck profiles): a profile left by 1.1.85/1.1.85.1
/// opens from a valid old-format cache that differs from the kept `before-v3`
/// original, and its v3 rewrite was refused at every start. Once the whole
/// journal has verified, the cache this owner opened from is replaced by v3;
/// the kept original stays byte for byte. Any other old-format file is still
/// refused.
#[test]
fn a_stuck_old_format_cache_becomes_v3_after_verification_keeping_the_original() {
    let (_tmp, config) = fixture();
    let path = config.root_dir.join("events.state-snapshot.json");
    let backup = config.root_dir.join("events.state-snapshot.before-v3.json");
    let schema = || serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap()["payload"]["schema"].clone();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    checkpoint(&store);
    let original = std::fs::read(&path).unwrap();
    store.append("run_later", "run.started", &json!({"actor":{"id":"fixture","kind":"local_user"},
        "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},"permissionSnapshot":[],"goal":"later"}),
        &config.created_at).unwrap();
    checkpoint(&store);
    let expected: Vec<String> = store.list_runs_for_wire().unwrap().iter().map(|r| r.json_stringify()).collect();
    drop(store);
    assert_eq!(schema(), "codevalanche-runtime-state@2");
    let stuck = std::fs::read(&path).unwrap();
    assert_ne!(stuck, original);
    std::fs::write(&backup, &original).unwrap();
    let wait_for_v3 = |store: &Arc<RuntimeStore>| {
        let (tx, rx) = std::sync::mpsc::channel();
        store.on_background_verification_settled(move |verified| tx.send(verified).unwrap());
        store.start_background_verification().unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(10)).unwrap());
        let start = std::time::Instant::now();
        while schema() != "codevalanche-runtime-state@3" && start.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(25));
        }
    };
    // Another old-format file than the one opened from is never replaced.
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(store.opening_cost()["path"], "snapshot");
    let mut other: Value = serde_json::from_slice(&stuck).unwrap();
    other["proof"]["note"] = json!("not the opened file");
    std::fs::write(&path, serde_json::to_vec(&other).unwrap()).unwrap();
    wait_for_v3(&store);
    assert_eq!(schema(), "codevalanche-runtime-state@2");
    drop(store);
    std::fs::write(&path, &stuck).unwrap();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(store.opening_cost()["path"], "snapshot");
    wait_for_v3(&store);
    assert_eq!(schema(), "codevalanche-runtime-state@3", "the opened stuck cache must be upgraded once verified");
    assert_eq!(std::fs::read(&backup).unwrap(), original, "the kept original is never replaced");
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    assert_eq!(store.opening_cost()["path"], "snapshot");
    verify(&store);
    let runs: Vec<String> = store.list_runs_for_wire().unwrap().iter().map(|r| r.json_stringify()).collect();
    assert_eq!(runs, expected);
    checkpoint(&store);
    assert_eq!(schema(), "codevalanche-runtime-state@3");
    assert_eq!(std::fs::read(&backup).unwrap(), original);
}

/// 1.1.85.2 lab (archive probe, Defect 3): when the cache cannot be used the
/// desktop open replays and verifies the whole log itself. Whoever registered
/// for the verification (the app's boot line and the window's "journal ready"
/// notice) must still be told once it is started, not wait forever.
#[test]
fn a_journal_that_opened_verified_still_announces_its_verification() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    checkpoint(&store);
    drop(store);
    let path = config.root_dir.join("events.state-snapshot.json");
    let mut broken: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    broken["payload"]["data"] = json!("dGFtcGVyZWQ=");
    std::fs::write(&path, serde_json::to_vec(&broken).unwrap()).unwrap();
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    assert_ne!(store.opening_cost()["path"], "snapshot");
    store.require_verified().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    store.on_background_verification_settled(move |verified| tx.send(verified).unwrap());
    assert!(rx.try_recv().is_err(), "nothing is announced before the verification is started");
    store.start_background_verification().unwrap();
    assert!(rx.recv_timeout(Duration::from_secs(10)).expect("verification never announced"));
    store.start_background_verification().unwrap();
    assert!(rx.recv_timeout(Duration::from_millis(200)).is_err(), "announced once");
}

#[test]
fn restored_projection_takes_the_decoded_arrays_without_an_extra_copy() {
    let mut row = json!({
        "state": { "evidence":[{"content":"large".repeat(131_072)}], "toolCalls":[] },
        "outputs": [], "scalars": {}
    });
    let content = |state: &Value| state["evidence"][0]["content"].as_str().unwrap().as_ptr() as usize;
    let original = content(&row["state"]);
    let projection = kernel::WireProjection::from_snapshot(&mut row, Arc::new(HashMap::new())).unwrap();
    assert_eq!(content(projection.logic_view()), original);
    assert_eq!(projection.logic_view()["evidence"][0]["content"].as_str().unwrap().len(), 655_360);
}

#[test]
fn desktop_migrates_idle_v2_after_verification_without_an_append() {
    let (_tmp, config) = fixture();
    let path = config.root_dir.join("events.state-snapshot.json");
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed_terminal_details(&store, &config);
    checkpoint(&store);
    let old = std::fs::read(&path).unwrap();
    let expected = store.list_runs_for_wire().unwrap()[0].json_stringify();
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let backup = config.root_dir.join("events.state-snapshot.before-v3.json");
    assert!(!backup.exists());
    assert_eq!(std::fs::read(&path).unwrap(), old);
    let (tx, rx) = std::sync::mpsc::channel();
    store.on_background_verification_settled(move |verified| tx.send(verified).unwrap());
    store.start_background_verification().unwrap();
    assert!(rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap());
    let start = std::time::Instant::now();
    loop {
        let current: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        if current["payload"]["schema"] == "codevalanche-runtime-state@3" { break; }
        assert!(start.elapsed().as_secs() < 5, "old format remained after verification");
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert_eq!(std::fs::read(backup).unwrap(), old);
    assert_eq!(store.list_runs_for_wire().unwrap()[0].json_stringify(), expected);
}

#[test]
fn an_unverified_swap_cannot_claim_unrelated_compaction_files_on_open() {
    let (_tmp, config) = fixture();
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    seed(&store);
    let history = store.read_run_full("run_fixture").unwrap();
    drop(store);
    let root = &config.root_dir;
    let swap = root.join("events.compaction.json");
    let names = ["events.jsonl.compacting-20261205T142118Z-aabbccdd",
                 "events.jsonl.compacting-20261206T142118Z-11223344"];
    let data = b"{\"kind\":\"run.started\",\"runId\":\"unconfirmed\"}\n";
    for name in names { std::fs::write(root.join(name), data).unwrap(); }
    let invalid = json!({"v":1, "tempEvents":names[0], "mac":"0".repeat(64)});
    std::fs::write(&swap, serde_json::to_vec(&invalid).unwrap()).unwrap();
    let store = RuntimeStore::open(config.clone()).unwrap();
    assert_eq!(store.read_run_full("run_fixture").unwrap(), history);
    assert!(!swap.exists());
    assert!(std::fs::read_dir(root).unwrap().flatten().any(|e| {
        e.file_name().to_string_lossy().starts_with("events.compaction.json.unverified-")
    }));
    let preserved = names.iter().filter(|n| std::fs::read(root.join(n)).is_ok_and(|v| v == data)).count();
    eprintln!("preserved unverified temporary journals={preserved}/2");
    assert_eq!(preserved, 2);
}
