use astra129_demand::sidecar_supervisor::{demand::IdleObservation, demand_observation::combine};
use serde_json::{json, Value};
fn update() -> Value {
    json!({"ok":true,"observation":{"schema":"codevalanche.update-restart-activity@1","activeTaskCount":0}})
}
fn node() -> Value {
    json!({"schema":"codevalanche.node-lifecycle-idle@1","status":"idle","backgroundInFlight":false,"pendingWakes":0,"activeMonitors":0,"scheduledAutomations":0,"unknownSources":[]})
}
#[test]
fn complete_empty_native_and_node_coverage_allows_sleep() {
    assert_eq!(combine(&update(), &node(), Some(0)), IdleObservation::Idle);
}
#[test]
fn reserved_native_work_and_pending_terminal_keep_node_awake() {
    let mut u = update();
    u["observation"]["activeTaskCount"] = json!(1);
    assert_eq!(combine(&u, &node(), Some(0)), IdleObservation::Busy);
    assert_eq!(combine(&update(), &node(), Some(1)), IdleObservation::Busy);
}
#[test]
fn scheduled_work_and_wake_monitors_keep_node_awake() {
    for key in ["pendingWakes", "activeMonitors", "scheduledAutomations"] {
        let mut n = node();
        n[key] = json!(1);
        n["status"] = json!("busy");
        assert_eq!(
            combine(&update(), &n, Some(0)),
            IdleObservation::Busy,
            "{key}"
        );
    }
}
#[test]
fn unknown_or_inconsistent_observations_never_authorize_sleep() {
    let mut n = node();
    n["pendingWakes"] = json!(1);
    assert_eq!(combine(&update(), &n, Some(0)), IdleObservation::Unknown);
    n = node();
    n["unknownSources"] = json!(["automation_inventory"]);
    assert_eq!(combine(&update(), &n, Some(0)), IdleObservation::Unknown);
    assert_eq!(
        combine(&json!({"ok":false}), &node(), Some(0)),
        IdleObservation::Unknown
    );
    assert_eq!(combine(&update(), &node(), None), IdleObservation::Unknown);
}

#[test]
fn mobile_transport_activity_and_unknown_coverage_keep_node_awake() {
    use astra129_demand::sidecar_supervisor::demand_observation::mobile_bridge;
    assert_eq!(
        mobile_bridge(&json!({"status":"starting","accessEnabled":true}), true),
        IdleObservation::Busy
    );
    assert_eq!(
        mobile_bridge(&json!({"status":"ready","accessEnabled":false}), false),
        IdleObservation::Busy
    );
    assert_eq!(
        mobile_bridge(&json!({"ok":false,"error":"feature_disabled"}), false),
        IdleObservation::Idle
    );
    assert_eq!(
        mobile_bridge(
            &json!({"ok":true,"status":"disabled","accessEnabled":false}),
            false
        ),
        IdleObservation::Idle
    );
    assert_eq!(
        mobile_bridge(&json!({"ok":false,"error":"host_lock_poisoned"}), false),
        IdleObservation::Unknown
    );
}

#[test]
fn shared_node_wire_contract_agrees_with_the_native_residency_join() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../fixtures/astra129/node-residency-contract.json"
    ))
    .unwrap();
    assert_eq!(contract["schema"], "astra129.node-residency-contract@1");
    for scenario in contract["cases"].as_array().unwrap() {
        // The Node test produces this exact canonical wire value from the
        // same fixture's source observations. Only the native join runs here.
        let mut node = contract["nodeCensusDefaults"].clone();
        if let Some(overrides) = scenario["expectedNode"].as_object() {
            node.as_object_mut().unwrap().extend(overrides.clone());
        }
        let mut native = contract["nativeDefaults"].clone();
        if let Some(count) = scenario.get("activeTaskCount") {
            native["observation"]["activeTaskCount"] = count.clone();
        }
        let terminals = scenario
            .get("terminalCount")
            .unwrap_or(&contract["terminalCountDefault"])
            .as_u64()
            .map(|count| usize::try_from(count).unwrap());
        let expected = match scenario["expectedRust"].as_str().unwrap() {
            "Idle" => IdleObservation::Idle,
            "Busy" => IdleObservation::Busy,
            "Unknown" => IdleObservation::Unknown,
            invalid => panic!("unknown contract result: {invalid}"),
        };
        assert_eq!(
            combine(&native, &node, terminals),
            expected,
            "{}",
            scenario["name"]
        );
    }
}
