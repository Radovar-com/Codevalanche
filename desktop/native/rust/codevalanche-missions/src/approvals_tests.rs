//! n10 S3: approvals (migration 6) and the external-actions journal
//! (migration 7) on the real store.

use serde_json::{json, Value};

use crate::approvals::*;
use crate::store_tests::open;

fn push(commit: &str, branch: &str, url: &str) -> Value {
    json!({
        "kind": "git_push",
        "repository": "/work",
        "push_url": url,
        "force": false,
        "updates": [{"source": commit, "destination": format!("refs/heads/{branch}"), "old": ""}],
    })
}

fn grant(id: &str, run: &str, action: Value, at: i64) -> NewApproval {
    NewApproval {
        approval_id: id.into(),
        workspace_id: "w1".into(),
        agent_id: "a1".into(),
        run_id: run.into(),
        harness: "codex".into(),
        kind: "git_push".into(),
        action,
        granted_at_ms: at,
        expires_at_ms: at + 600_000,
    }
}

#[test]
fn n10_s3_store_approval_used_once_and_journaled_before_sending() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(&dir);
    let action = push("c1", "main", "/remote.git");
    s.grant_approval(grant("ap1", "run1", action.clone(), 1_000)).unwrap();

    let used = s.consume_approval("run1", &action, "/remote.git", 2_000).unwrap().expect("matching approval");
    assert_eq!(used.approval_id, "ap1");
    // The journal row exists, pending, before anything was sent.
    let row = s.external_action(&used.action_id).unwrap().unwrap();
    assert_eq!(row.state, ActionState::Pending);
    assert_eq!((row.agent_id.as_str(), row.run_id.as_str(), row.target.as_str()), ("a1", "run1", "/remote.git"));
    assert_eq!(row.approval_id.as_deref(), Some("ap1"));

    // A second use is refused.
    assert_eq!(s.consume_approval("run1", &action, "/remote.git", 2_001).unwrap_or(None), None);
    assert!(s.finish_external_action(&used.action_id, ActionState::Succeeded, Some(json!({"exit": 0}))).unwrap());
    assert_eq!(s.external_action("ap1").unwrap().unwrap().state, ActionState::Succeeded);
    assert_eq!(s.consume_approval("run1", &action, "/remote.git", 2_002).unwrap(), None, "still used once only");
    // A result never moves a finished row.
    assert!(!s.finish_external_action("ap1", ActionState::Failed, None).unwrap());
}

#[test]
fn n10_s3_store_approval_bound_to_the_exact_action() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(&dir);
    s.grant_approval(grant("ap1", "run1", push("c1", "main", "/r1.git"), 1_000)).unwrap();
    for (label, other) in [
        ("another commit", push("c2", "main", "/r1.git")),
        ("another ref", push("c1", "release", "/r1.git")),
        ("another remote URL", push("c1", "main", "/r2.git")),
    ] {
        assert_eq!(s.consume_approval("run1", &other, "/r", 2_000).unwrap(), None, "{label}");
    }
    let mut forced = push("c1", "main", "/r1.git");
    forced["force"] = json!(true);
    assert_eq!(s.consume_approval("run1", &forced, "/r", 2_000).unwrap(), None, "forced");
    assert_eq!(s.consume_approval("run2", &push("c1", "main", "/r1.git"), "/r", 2_000).unwrap(), None, "another run");
    // The same action written with its keys in another order is the same action.
    let reordered: Value = serde_json::from_str(
        r#"{"updates":[{"old":"","destination":"refs/heads/main","source":"c1"}],"force":false,"push_url":"/r1.git","repository":"/work","kind":"git_push"}"#,
    )
    .unwrap();
    assert!(s.consume_approval("run1", &reordered, "/r1.git", 2_000).unwrap().is_some());
}

#[test]
fn n10_s3_store_approval_expires_and_stop_revokes_it() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(&dir);
    let action = push("c1", "main", "/r.git");
    s.grant_approval(grant("old", "run1", action.clone(), 1_000)).unwrap();
    assert_eq!(s.consume_approval("run1", &action, "/r.git", 1_000 + 601_000).unwrap(), None, "601 s later");
    assert_eq!(s.consume_approval("run1", &action, "/r.git", 999).unwrap(), None, "before it was given");

    s.grant_approval(grant("fresh", "run1", action.clone(), 700_000)).unwrap();
    s.grant_approval(grant("other", "run9", action.clone(), 700_000)).unwrap();
    assert_eq!(s.revoke_run_approvals("run1").unwrap(), 2, "both unused approvals of run1");
    assert_eq!(s.consume_approval("run1", &action, "/r.git", 700_001).unwrap(), None, "Stop revoked it");
    assert!(s.consume_approval("run9", &action, "/r.git", 700_001).unwrap().is_some(), "another run keeps its own");
    assert_eq!(s.revoke_run_approvals("run9").unwrap(), 0, "a used approval is not revoked");

    let bad = NewApproval { expires_at_ms: 1_000, ..grant("x", "run1", action, 1_000) };
    assert_eq!(s.grant_approval(bad).unwrap_err().code, "approval_already_expired");
}

#[test]
fn n10_s3_13_external_action_logged_before_dispatch_and_unknown_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let action = json!({"tool": "connector.send", "account": "acc", "to": "x", "contentHash": "h"});
    {
        let s = open(&dir);
        s.begin_external_action(NewExternalAction {
            action_id: "act1".into(),
            workspace_id: "w1".into(),
            agent_id: "a1".into(),
            run_id: "run1".into(),
            approval_id: None,
            kind: "connector_send".into(),
            target: "x".into(),
            action: action.clone(),
        })
        .unwrap();
        // The fake connector stops in the middle: the app is gone before a result.
        assert_eq!(s.external_action("act1").unwrap().unwrap().state, ActionState::Pending);
    }
    let s = open(&dir);
    assert_eq!(s.settle_interrupted_actions().unwrap(), vec!["act1".to_owned()]);
    let row = s.external_action("act1").unwrap().unwrap();
    assert_eq!(row.state, ActionState::Unknown);
    assert_eq!(s.open_external_actions("w1").unwrap().len(), 1);
    // A late result does not rewrite an unknown outcome; only the owner does.
    assert!(!s.finish_external_action("act1", ActionState::Succeeded, None).unwrap());
}

#[test]
fn n10_s3_14_unknown_result_not_retried_until_the_owner_says() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(&dir);
    let action = push("c1", "main", "/r.git");
    s.grant_approval(grant("ap1", "run1", action.clone(), 1_000)).unwrap();
    let used = s.consume_approval("run1", &action, "/r.git", 2_000).unwrap().unwrap();
    s.settle_interrupted_actions().unwrap();
    assert_eq!(s.external_action(&used.action_id).unwrap().unwrap().state, ActionState::Unknown);

    // The agent repeats the same push with a new approval: refused, and the
    // new approval stays unused.
    s.grant_approval(grant("ap2", "run2", action.clone(), 3_000)).unwrap();
    let err = s.consume_approval("run2", &action, "/r.git", 3_001).unwrap_err();
    assert_eq!(err.code, "external_action_outcome_unknown");
    let again = NewExternalAction {
        action_id: "act2".into(),
        workspace_id: "w1".into(),
        agent_id: "a1".into(),
        run_id: "run2".into(),
        approval_id: None,
        kind: "git_push".into(),
        target: "/r.git".into(),
        action: action.clone(),
    };
    assert_eq!(s.begin_external_action(again.clone()).unwrap_err().code, "external_action_outcome_unknown");

    // The owner's three choices: "try again" frees it for the new approval.
    assert!(s.owner_settles_external_action(&used.action_id, OwnerVerdict::TryAgain).unwrap());
    let settled = s.external_action(&used.action_id).unwrap().unwrap();
    assert_eq!(settled.state, ActionState::Failed);
    assert_eq!(settled.result, Some(json!({"settledBy": "owner", "verdict": "try_again"})));
    assert!(s.consume_approval("run2", &action, "/r.git", 3_002).unwrap().is_some());
    assert!(!s.owner_settles_external_action(&used.action_id, OwnerVerdict::Done).unwrap(), "already settled");
}

#[test]
fn n10_s3_store_canonical_form_sorts_keys_at_every_level() {
    let a: Value = serde_json::from_str(r#"{"b":1,"a":{"y":[{"q":1,"p":2}],"x":"s"}}"#).unwrap();
    assert_eq!(canonical_action(&a), r#"{"a":{"x":"s","y":[{"p":2,"q":1}]},"b":1}"#);
    assert_eq!(action_hash("").len(), 64);
}

#[test]
fn n10_s3_store_run_owner_names_the_agent_or_the_coordinator() {
    use crate::store_tests::{agent, project};
    let dir = tempfile::tempdir().unwrap();
    let s = open(&dir);
    s.ensure_project(project("ws1")).unwrap();
    s.insert_agents(vec![agent("ws1", "a1")]).unwrap();
    s.update_agent("a1", None, |a| {
        a.run_id = Some("run_a".into());
        Ok(())
    })
    .unwrap();
    s.update_project("ws1", |p| {
        p.coordinator_run_id = Some("run_c".into());
        Ok(())
    })
    .unwrap();
    assert_eq!(s.run_owner("run_a").unwrap(), Some(("ws1".into(), "a1".into())));
    assert_eq!(s.run_owner("run_c").unwrap(), Some(("ws1".into(), crate::model::COORDINATOR.into())));
    assert_eq!(s.run_owner("run_x").unwrap(), None, "not a Missions run");
}

#[test]
fn n10_s3_store_a_run_that_ends_leaves_its_unreported_actions_unknown() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(&dir);
    let action = push("c1", "main", "/r.git");
    s.grant_approval(grant("ap1", "run1", action.clone(), 1_000)).unwrap();
    s.grant_approval(grant("ap2", "run2", action.clone(), 1_000)).unwrap();
    s.consume_approval("run1", &action, "/r.git", 2_000).unwrap().unwrap();
    let other = push("c2", "main", "/r.git");
    s.grant_approval(grant("ap3", "run2", other.clone(), 1_000)).unwrap();
    s.consume_approval("run2", &other, "/r.git", 2_000).unwrap().unwrap();
    assert_eq!(s.settle_run_actions("run1").unwrap(), vec!["ap1".to_owned()]);
    assert_eq!(s.external_action("ap1").unwrap().unwrap().state, ActionState::Unknown);
    assert_eq!(s.external_action("ap3").unwrap().unwrap().state, ActionState::Pending, "another run is untouched");
}
