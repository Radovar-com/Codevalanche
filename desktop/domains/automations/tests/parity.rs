use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::path::PathBuf;
#[test]
fn ordered_fingerprints_match_fixed_node_contract() {
    let f: Value = serde_json::from_str(include_str!(
        "../../../../tests/automations/fn7-fingerprints.json"
    ))
    .unwrap();
    let a: Automation = serde_json::from_value(f["automation"].clone()).unwrap();
    let d = capture_definition(&a).unwrap();
    assert_eq!(d, f["definition"]);
    assert_eq!(d["digest"], f["digest"]);
    let w = Workspace {
        id: a.workspace_id.clone(),
        root: a.workspace_root.clone(),
        metadata_root: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/.tmp"),
        time_zone: "Europe/Helsinki".into(),
    };
    let p = projection(&a, &w, &d, None, false).unwrap();
    let mut got = serde_json::to_value(&p).unwrap();
    let mut want = f["projection"].clone();
    // On every system: the recorded fingerprint belongs to the recorded
    // projection, so changing one without the other is caught off Windows too.
    let mut recorded = want.clone();
    let fingerprint = recorded.as_object_mut().unwrap().shift_remove("fingerprint").unwrap();
    assert_eq!(ordered_fingerprint(&recorded).unwrap(), fingerprint);
    // The fixture was recorded on Windows, where the root digest folds the
    // drive letter (as Node does there); elsewhere the root-derived fields
    // differ by design and the rest must still match.
    if !cfg!(windows) {
        for key in ["authorityId", "workspaceRootDigest", "fingerprint"] {
            got.as_object_mut().unwrap().remove(key);
            want.as_object_mut().unwrap().remove(key);
        }
    }
    assert_eq!(got, want);
}
fn scheduled() -> (Automation, Workspace) {
    let f: Value = serde_json::from_str(include_str!(
        "../../../../tests/automations/fn7-fingerprints.json"
    ))
    .unwrap();
    let mut a: Automation = serde_json::from_value(f["automation"].clone()).unwrap();
    a.trigger = json!({"type":"schedule","preset":"daily","time":"3:30"});
    let w = Workspace {
        id: a.workspace_id.clone(),
        root: a.workspace_root.clone(),
        metadata_root: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/.tmp"),
        time_zone: "Europe/Helsinki".into(),
    };
    (a, w)
}
#[test]
fn dst_spring_gap_uses_first_valid_instant_and_autumn_uses_first_overlap() {
    let (a, w) = scheduled();
    let before = millis("2026-03-28T23:59:59.000Z").unwrap();
    assert_eq!(
        iso(next_run(&a, &w, before).unwrap().unwrap()).unwrap(),
        "2026-03-29T01:00:00.000Z"
    );
    let before = millis("2026-10-24T23:59:59.000Z").unwrap();
    assert_eq!(
        iso(next_run(&a, &w, before).unwrap().unwrap()).unwrap(),
        "2026-10-25T00:30:00.000Z"
    );
    let after_first = millis("2026-10-25T00:30:00.000Z").unwrap();
    assert_eq!(
        iso(next_run(&a, &w, after_first).unwrap().unwrap()).unwrap(),
        "2026-10-26T01:30:00.000Z"
    );
}
#[test]
fn hourly_fires_both_real_repeated_hours() {
    let (mut a, w) = scheduled();
    a.trigger = json!({"type":"schedule","preset":"hourly","time":"0:30"});
    let first = millis("2026-10-25T00:30:00.000Z").unwrap();
    assert_eq!(
        iso(next_run(&a, &w, first).unwrap().unwrap()).unwrap(),
        "2026-10-25T01:30:00.000Z"
    );
}
#[test]
fn native_modes_match_harness_contract_and_policy_floor() {
    for mode in ["plan", "build", "edit", "yolo", "auto"] {
        assert!(permission_valid(
            Some("zcode"),
            Some(&json!({"contractId":"zcode","value":mode,"native":{"mode":mode}}))
        ))
    }
    assert!(permission_valid(Some("gemini-cli"), None));
    // Every agent with nothing to pick, as the form allows: none is refused
    // after the form saved it (ACP, OpenCode, Pi and Muse were, until 8 Nov 2026).
    for agent in ["deepseek-harness", "gemini-cli", "grok", "acp", "opencode", "pi", "muse"] {
        assert!(permission_valid(Some(agent), None), "{agent}");
    }
    // The three that need a mode still need one.
    for agent in ["codex", "claude-code", "zcode"] {
        assert!(!permission_valid(Some(agent), None), "{agent}");
    }
    assert!(!permission_valid(None, None));
    assert!(!permission_valid(Some(""), None));
    let p = normalized_retry(&json!({"strategy":"fixed","maxAttempts":1.9,"baseDelayMs":1500.9}));
    assert_eq!(p.max_attempts, 2);
    assert_eq!(p.base_delay_ms, 1500);
}
