//! A Stop pressed while the turn starts its tool (23 Dec 2026): the Stop answered with an error.
use super::*;
use crate::JournalConfig;

const NOW: &str = "2026-12-23T10:00:00.000Z";
const TOOL: &str = "tool_wake";
const RUNTIME: &str = "11111111-1111-4111-8111-111111111111";

fn requested() -> (tempfile::TempDir, std::sync::Arc<RuntimeStore>) {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned temporary directory");
    let temp = tempfile::tempdir_in(root).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"), owner_id: "owner".into(), external_key: None, created_at: NOW.into(),
    }).unwrap();
    store.append("run_a", "run.started", &json!({"runtimeContractVersion":1,"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}), NOW).unwrap();
    append(&store, "tool.requested", json!({"input":{"prompt":"hello"}}));
    store.append("run_a", "run.cancel.requested", &json!({"reason":"stop"}), NOW).unwrap();
    (temp, store)
}

fn append(store: &RuntimeStore, kind: &str, extra: Value) {
    let mut payload = json!({"toolCallId":TOOL,"capabilityId":"external_agent.run","providerId":"external-agent"});
    payload.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    append_tool(store, "run_a", kind, &payload, NOW, "owner", RUNTIME).unwrap();
}

fn tool(store: &RuntimeStore) -> Value {
    let events = store.read_run_for_wire("run_a").unwrap();
    crate::kernel::replay_wire_events(&events).unwrap().logic_view()["toolCalls"][0].clone()
}

#[test]
fn a_stop_leaves_a_tool_that_started_after_it_read_the_log_to_its_own_end() {
    let (_temp, store) = requested();
    let seen = tool(&store);
    let mut writes = 0;
    fail_unstarted_tool(&store, "run_a", &seen, NOW, &mut || {
        writes += 1;
        append(&store, "tool.started", json!({}));
    }).expect("the Stop is not refused");
    assert_eq!(writes, 1);
    assert_eq!(tool(&store)["status"], "running", "a tool that runs is not said to have never started");
}

#[test]
fn a_stop_closes_a_tool_that_never_started() {
    let (_temp, store) = requested();
    fail_unstarted_tool(&store, "run_a", &tool(&store), NOW, &mut || {}).unwrap();
    assert_eq!(tool(&store)["status"], "failed");
}

/// The count of updates is text, so it goes on past what a number can hold.
#[test]
fn a_count_kept_as_text_grows_past_what_a_number_holds_and_stops_at_its_limit() {
    for (value, next) in [("0", "1"), ("9", "10"), ("999", "1000"), ("90071992547409931234567890", "90071992547409931234567891")] {
        assert_eq!(super::increment(value).unwrap(), next);
    }
    for value in ["", "+1", "-1", " 1", "1 ", "1.0", "1e3"] {
        assert_eq!(super::increment(value).unwrap_err().code, "operation_wire_integer_invalid", "{value:?}");
    }
    assert_eq!(super::increment(&"9".repeat(128)).unwrap_err().code, "operation_wire_integer_overflow");
}
