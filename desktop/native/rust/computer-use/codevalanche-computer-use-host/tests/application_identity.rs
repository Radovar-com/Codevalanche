#![expect(
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
//! CU-W05 (M-CU::F12): a remembered approval belongs to the executable that
//! was approved, not to its path; a person's "Never allow" survives every
//! transition; approvals stored before content identity are not silently
//! carried over.

use codevalanche_computer_use_host::{
    windows_identity_for_executable, windows_path_digest, ApplicationRule, ComputerUseGrantStore,
    GrantAuthorization, GrantDecision, GrantScope,
};
use codevalanche_computer_use_protocol::{ApplicationIdentity, ControlTier};

fn rule(
    grant_id: &str,
    identity: &ApplicationIdentity,
    decision: GrantDecision,
    scope: GrantScope,
    run_id: Option<&str>,
) -> ApplicationRule {
    ApplicationRule {
        grant_id: grant_id.to_owned(),
        identity: identity.clone(),
        display_name: "fixture.exe".to_owned(),
        control_tier: ControlTier::Full,
        decision,
        scope,
        session_id: run_id.map(str::to_owned),
        approved_at_ms: 1,
        revoked_at_ms: None,
    }
}

fn store(directory: &tempfile::TempDir) -> ComputerUseGrantStore {
    ComputerUseGrantStore::empty(directory.path().join("grants.json"))
}

fn ask(store: &ComputerUseGrantStore, identity: &ApplicationIdentity) -> GrantAuthorization {
    store.authorize("any", identity, ControlTier::Full, "run-later")
}

/// The identity format this host used before content identity.
fn legacy_identity(path: &std::path::Path) -> ApplicationIdentity {
    ApplicationIdentity {
        canonical_id: format!(
            "windows-exe:{}",
            path.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .to_ascii_lowercase()
        ),
        digest: windows_path_digest(path),
    }
}

#[test]
fn a_changed_binary_at_the_same_path_does_not_inherit_always_allow() {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory.path().join("fixture.exe");
    std::fs::write(&executable, b"approved program").unwrap();
    let approved = windows_identity_for_executable(&executable);
    let mut grants = store(&directory);
    grants
        .upsert(rule(
            "g",
            &approved,
            GrantDecision::Allow,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(
        ask(&grants, &approved),
        GrantAuthorization::Allowed,
        "healthy control"
    );

    std::fs::write(&executable, b"a different program at the same path").unwrap();
    let replaced = windows_identity_for_executable(&executable);
    assert_ne!(
        approved, replaced,
        "the identity must name the executable's content"
    );
    assert_eq!(ask(&grants, &replaced), GrantAuthorization::Missing);
}

#[test]
fn two_executables_with_the_same_name_are_different_applications() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(directory.path().join("a")).unwrap();
    std::fs::create_dir_all(directory.path().join("b")).unwrap();
    let first = directory.path().join("a").join("tool.exe");
    let second = directory.path().join("b").join("tool.exe");
    std::fs::write(&first, b"first tool").unwrap();
    std::fs::write(&second, b"second tool").unwrap();
    let first_identity = windows_identity_for_executable(&first);
    let mut grants = store(&directory);
    grants
        .upsert(rule(
            "g",
            &first_identity,
            GrantDecision::Allow,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(
        ask(&grants, &windows_identity_for_executable(&second)),
        GrantAuthorization::Missing
    );
}

#[test]
fn a_moved_application_asks_again_but_its_deny_follows_it() {
    let directory = tempfile::tempdir().unwrap();
    let original = directory.path().join("fixture.exe");
    std::fs::write(&original, b"same bytes").unwrap();
    let before = windows_identity_for_executable(&original);
    std::fs::create_dir_all(directory.path().join("moved")).unwrap();
    let moved = directory.path().join("moved").join("renamed.exe");
    std::fs::rename(&original, &moved).unwrap();
    let after = windows_identity_for_executable(&moved);

    let mut allowed = store(&directory);
    allowed
        .upsert(rule(
            "g",
            &before,
            GrantDecision::Allow,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(
        ask(&allowed, &after),
        GrantAuthorization::Missing,
        "never widened by a move"
    );

    let mut denied = store(&directory);
    denied
        .upsert(rule(
            "d",
            &before,
            GrantDecision::Deny,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(ask(&denied, &after), GrantAuthorization::Denied);
}

#[test]
fn a_deny_survives_a_replaced_binary_and_beats_a_newer_allow() {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory.path().join("fixture.exe");
    std::fs::write(&executable, b"denied program").unwrap();
    let denied_identity = windows_identity_for_executable(&executable);
    std::fs::write(&executable, b"updated program").unwrap();
    let updated = windows_identity_for_executable(&executable);
    let mut grants = store(&directory);
    grants
        .upsert(rule(
            "d",
            &denied_identity,
            GrantDecision::Deny,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    grants
        .upsert(rule(
            "s",
            &updated,
            GrantDecision::Allow,
            GrantScope::Session,
            Some("run-later"),
        ))
        .unwrap();
    assert_eq!(ask(&grants, &updated), GrantAuthorization::Denied);
}

#[test]
fn legacy_path_only_rules_keep_their_deny_but_not_their_allow() {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory.path().join("fixture.exe");
    std::fs::write(&executable, b"program").unwrap();
    let current = windows_identity_for_executable(&executable);
    let legacy = legacy_identity(&executable);

    let mut allowed = store(&directory);
    allowed
        .upsert(rule(
            "old-allow",
            &legacy,
            GrantDecision::Allow,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(
        ask(&allowed, &current),
        GrantAuthorization::Missing,
        "a path-only Always allow is legacy-unverified: the person confirms the app once"
    );
    // Confirming it once replaces the legacy approval instead of listing the app twice.
    allowed
        .upsert(rule(
            "new-allow",
            &current,
            GrantDecision::Allow,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(ask(&allowed, &current), GrantAuthorization::Allowed);
    assert_eq!(allowed.rules().len(), 1);

    let mut denied = store(&directory);
    denied
        .upsert(rule(
            "old-deny",
            &legacy,
            GrantDecision::Deny,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(ask(&denied, &current), GrantAuthorization::Denied);
}

#[test]
fn an_unreadable_executable_is_never_always_allowed_but_a_task_approval_still_works() {
    let directory = tempfile::tempdir().unwrap();
    let missing = directory.path().join("unreadable.exe");
    let unverified = windows_identity_for_executable(&missing);
    assert!(
        unverified.canonical_id.ends_with("#content-unverified"),
        "{}",
        unverified.canonical_id
    );
    let mut grants = store(&directory);
    grants
        .upsert(rule(
            "g",
            &unverified,
            GrantDecision::Allow,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(ask(&grants, &unverified), GrantAuthorization::Missing);
    grants
        .upsert(rule(
            "s",
            &unverified,
            GrantDecision::Allow,
            GrantScope::Session,
            Some("run-later"),
        ))
        .unwrap();
    assert_eq!(ask(&grants, &unverified), GrantAuthorization::Allowed);
    assert_eq!(
        grants.authorize("any", &unverified, ControlTier::Full, "another-run"),
        GrantAuthorization::Missing
    );
}

#[test]
fn the_path_hash_is_only_the_path_binding() {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory.path().join("Fixture.EXE");
    std::fs::write(&executable, b"bytes").unwrap();
    let identity = windows_identity_for_executable(&executable);
    assert_eq!(identity.digest, windows_path_digest(&executable));
    assert!(identity
        .canonical_id
        .starts_with("windows-exe:fixture.exe#content-sha256:"));
    // sha256("bytes")
    assert!(identity
        .canonical_id
        .ends_with("277089d91c0bdf4f2e6862ba7e4a07605119431f5d13f726dd352b06f1b206a9"));
}

/// What the code from before content identity matched a deny with: the exact
/// canonical id and path digest. A revert of CU-W05 runs this comparison.
fn pre_content_identity_code_denies(
    grants: &ComputerUseGrantStore,
    identity: &ApplicationIdentity,
) -> bool {
    grants.rules().iter().any(|rule| {
        rule.decision == GrantDecision::Deny
            && rule.revoked_at_ms.is_none()
            && rule.identity.canonical_id == identity.canonical_id
            && rule.identity.digest == identity.digest
    })
}

#[test]
fn a_content_bound_deny_still_denies_after_a_revert_to_path_only_matching() {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory.path().join("fixture.exe");
    std::fs::write(&executable, b"refused program").unwrap();
    let current = windows_identity_for_executable(&executable);
    assert!(current.canonical_id.contains("#content-sha256:"));
    let mut grants = store(&directory);
    grants
        .upsert(rule(
            "deny-1",
            &current,
            GrantDecision::Deny,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(ask(&grants, &current), GrantAuthorization::Denied);
    assert!(
        pre_content_identity_code_denies(&grants, &legacy_identity(&executable)),
        "after a revert the old exact match must still find the person's refusal"
    );

    // Saving the same deny again keeps one companion, not two.
    grants
        .upsert(rule(
            "deny-1",
            &current,
            GrantDecision::Deny,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(grants.rules().len(), 2, "{:?}", grants.rules());

    // One Remove withdraws the deny and its companion.
    assert!(grants.revoke("deny-1", 5));
    assert!(!pre_content_identity_code_denies(
        &grants,
        &legacy_identity(&executable)
    ));
    assert_ne!(ask(&grants, &current), GrantAuthorization::Denied);
}

#[test]
fn an_allow_keeps_no_path_only_companion() {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory.path().join("fixture.exe");
    std::fs::write(&executable, b"approved program").unwrap();
    let current = windows_identity_for_executable(&executable);
    let mut grants = store(&directory);
    grants
        .upsert(rule(
            "allow-1",
            &current,
            GrantDecision::Allow,
            GrantScope::Always,
            None,
        ))
        .unwrap();
    assert_eq!(grants.rules().len(), 1, "a revert must not widen an Allow");
}
