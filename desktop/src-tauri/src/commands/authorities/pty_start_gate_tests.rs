//! The PTY start gate, end to end through the authority: workspace admission,
//! the containment re-check at the start, the bounds on retained plans, and
//! the owner decision of 7 Oct 2026 (no approval prompt; `approved: false`
//! still denies). A child of `pty`, so it reaches the authority's private
//! state exactly as `pty::tests` does; it lives in its own file so `pty.rs`
//! stays under its architecture ceiling.

use std::time::Duration;

use tempfile::tempdir;

use super::*;

/// A PTY authority with a REAL registry, rooted at a profile, and the
/// workspace a product-created project lives in.
fn contained_authority(
    profile: &std::path::Path,
) -> (
    PtyAuthorityImpl,
    Arc<super::super::workspace_roots::WorkspaceRootRegistry>,
    std::path::PathBuf,
) {
    let storage_root = profile.join(".creator-workspaces");
    let workspace = storage_root.join("local").join("ws_1");
    std::fs::create_dir_all(&workspace).expect("workspace");
    let registry = Arc::new(super::super::workspace_roots::WorkspaceRootRegistry::new(
        storage_root,
    ));
    let authority = PtyAuthorityImpl::new(PtyConfig {
        transcript_root: Some(profile.join("pty-transcripts")),
        // No packaged host. A start that reaches the host answers
        // `codevalanche_pty_native_unavailable`, which is how these tests
        // tell "the gate let it through" from "the gate refused it".
        packaged_native_dir: None,
        frame_sink: null_frame_sink(),
        redactor_factory: fail_closed_redactor_factory(),
        workspace_roots: registry.clone(),
    });
    (authority, registry, workspace)
}

fn start(authority: &PtyAuthorityImpl, request: Value) -> Value {
    authority.invoke("pty.start", &request)
}

fn plan_session(authority: &PtyAuthorityImpl, request: Value) -> (Value, String) {
    let planned = authority.invoke("pty.plan", &request);
    let session_id = planned["sessionId"].as_str().expect("session id").to_owned();
    (planned, session_id)
}

/// THE DEFECT, CLOSED (`AUDIT-API-SURFACE-20260902` §4, HIGH).
///
/// `pty.plan` used to take `workspaceRoot` off the request and only ask
/// whether it was absolute, so `{"workspaceRoot":"C:\\"}` produced an
/// ALLOWED plan whose cwd containment was measured against the drive.
#[test]
fn a_workspace_root_the_registry_does_not_admit_never_becomes_a_plan() {
    let profile = tempdir().expect("tempdir");
    let (authority, _registry, workspace) = contained_authority(profile.path());

    for hostile in [
        "C:\\".to_owned(),
        "C:\\Windows".to_owned(),
        profile.path().to_string_lossy().into_owned(),
        profile
            .path()
            .join("elsewhere")
            .to_string_lossy()
            .into_owned(),
    ] {
        let planned = authority.invoke("pty.plan", &json!({ "workspaceRoot": hostile }));
        assert_eq!(
            planned["plan"]["risk"],
            json!("blocked"),
            "{hostile} produced a spawnable plan"
        );
        // And nothing was retained, so no later start can reference it.
        assert_eq!(
            authority.state.lock().unwrap().plans.len(),
            0,
            "{hostile} left a plan behind"
        );
    }

    // A workspace the product actually owns still plans.
    let planned = authority.invoke(
        "pty.plan",
        &json!({ "workspaceRoot": workspace.to_string_lossy() }),
    );
    assert_eq!(planned["plan"]["risk"], json!("allow"));
    assert_eq!(authority.state.lock().unwrap().plans.len(), 1);
}

/// Admission is not a lifetime grant: a folder the OS dialog returned is
/// admitted, and only then does a plan appear.
#[test]
fn a_folder_the_host_dialog_returned_becomes_plannable_and_not_before() {
    let profile = tempdir().expect("tempdir");
    let project = tempdir().expect("project");
    let (authority, registry, _workspace) = contained_authority(profile.path());
    let root = project.path().to_string_lossy().into_owned();

    assert_eq!(
        authority.invoke("pty.plan", &json!({ "workspaceRoot": root.clone() }))["plan"]["risk"],
        json!("blocked")
    );
    registry.admit_picked(project.path());
    assert_eq!(
        authority.invoke("pty.plan", &json!({ "workspaceRoot": root }))["plan"]["risk"],
        json!("allow")
    );
}

/// OWNER DECISION, 7 Oct 2026 (`pty_plan`'s docs): a terminal the person
/// opens from the Studio starts with no "Start a terminal?" modal and no
/// approval step. The authority has no prompt left to call; what proves the
/// gate let the start through is that it reached the PTY host — absent in a
/// test build — and was refused THERE, not at the gate.
#[test]
fn a_governed_user_start_spawns_with_no_prompt() {
    let profile = tempdir().expect("tempdir");
    let (authority, _registry, workspace) = contained_authority(profile.path());
    let shell = crate::platform::pty::default_shell(crate::platform::DesktopPlatform::current());
    let (planned, session_id) = plan_session(
        &authority,
        json!({ "workspaceRoot": workspace.to_string_lossy(), "shell": shell }),
    );
    // The plan the Studio reads: allowed, no approval sentence to show, the
    // seam's own owner stamp and the host's frozen invocation.
    assert_eq!(planned["plan"]["risk"], json!("allow"));
    assert!(planned["plan"]["reason"].is_null(), "{planned}");
    assert_eq!(planned["plan"]["owner"]["kind"], json!("user"));
    assert_eq!(planned["plan"]["owner"]["seam"], json!("user_terminal_ui"));
    assert_eq!(
        planned["plan"]["invocation"],
        serde_json::to_value(super::super::pty_plan::build_invocation(shell)).expect("invocation")
    );

    // The Studio's real request: `{ sessionId, cols, rows }`, no `approved`.
    let started = start(
        &authority,
        json!({ "sessionId": session_id, "cols": 80, "rows": 24 }),
    );
    assert_eq!(
        started["error"],
        json!("codevalanche_pty_native_unavailable"),
        "a governed start the person made was stopped before the host: {started}"
    );

    // `approved: true` is neither needed nor anything more.
    let (_, again) = plan_session(
        &authority,
        json!({ "workspaceRoot": workspace.to_string_lossy() }),
    );
    let started = start(
        &authority,
        json!({ "sessionId": again, "approved": true, "cols": 80, "rows": 24 }),
    );
    assert_eq!(started["error"], json!("codevalanche_pty_native_unavailable"));
}

/// `approved: false` keeps its one meaning: the person cancelled, and the
/// start is denied before the host.
#[test]
fn a_cancel_in_the_studio_still_denies_the_start() {
    let profile = tempdir().expect("tempdir");
    let (authority, _registry, workspace) = contained_authority(profile.path());
    let (_, session_id) = plan_session(
        &authority,
        json!({ "workspaceRoot": workspace.to_string_lossy() }),
    );
    let started = start(
        &authority,
        json!({ "sessionId": session_id, "approved": false }),
    );
    assert_eq!(
        started["error"],
        json!("codevalanche_pty_approval_required")
    );
    assert!(authority.state.lock().unwrap().sessions.is_empty());
}

/// What the prompt used to sit in front of still refuses on its own, with
/// no prompt: a root the host did not admit, a cwd outside the workspace
/// (lexically, or through a junction), and a shell outside the governed
/// three. None of them leaves a plan a start could use.
#[test]
fn containment_and_the_shell_vocabulary_still_refuse_without_a_prompt() {
    let profile = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    let (authority, _registry, workspace) = contained_authority(profile.path());
    let root = workspace.to_string_lossy().into_owned();
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut refused = vec![
        json!({ "workspaceRoot": "C:\\" }),
        json!({ "workspaceRoot": outside.path().to_string_lossy() }),
        json!({ "workspaceRoot": root, "cwd": outside.path().to_string_lossy() }),
        json!({ "workspaceRoot": root, "cwd": workspace.join("..").join("..").to_string_lossy() }),
        json!({ "workspaceRoot": root, "shell": "fish" }),
    ];
    #[cfg(windows)]
    {
        let link = workspace.join("escape");
        let made = std::process::Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &outside.path().to_string_lossy(),
            ])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false);
        // Junction creation can be unavailable on a host; the lexical
        // cases above still run.
        if made {
            refused.push(json!({ "workspaceRoot": root, "cwd": link.to_string_lossy() }));
        }
    }
    for request in refused {
        let (planned, session_id) = plan_session(&authority, request.clone());
        assert_eq!(planned["plan"]["risk"], json!("blocked"), "{request}");
        assert_eq!(
            start(&authority, json!({ "sessionId": session_id, "cols": 80, "rows": 24 }))["error"],
            json!("codevalanche_pty_no_authorized_plan"),
            "{request} started without a prompt"
        );
    }
    assert!(authority.state.lock().unwrap().plans.is_empty());
    assert!(authority.state.lock().unwrap().sessions.is_empty());
}

/// `cmd /c mklink /J link target`; `false` when the host cannot make one.
fn junction(link: &std::path::Path, target: &std::path::Path) -> bool {
    cfg!(windows)
        && std::process::Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
}

/// Containment is decided again at the start (review, 7 Oct 2026). A plan
/// is kept between `pty.plan` and `pty.start`; a cwd — or the workspace
/// root itself — turned into a junction out of the workspace in between
/// must not inherit the verdict the plan was given before it existed.
#[test]
fn a_junction_swapped_in_after_the_plan_is_refused_at_the_start() {
    let profile = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    let (authority, registry, workspace) = contained_authority(profile.path());

    // The cwd: a real folder when planned, a junction out when started.
    let sub = workspace.join("sub");
    std::fs::create_dir_all(&sub).expect("sub");
    let (planned, swapped_cwd) = plan_session(
        &authority,
        json!({ "workspaceRoot": workspace.to_string_lossy(), "cwd": sub.to_string_lossy() }),
    );
    assert_eq!(planned["plan"]["risk"], json!("allow"), "{planned}");
    std::fs::remove_dir(&sub).expect("remove sub");
    if !junction(&sub, outside.path()) {
        // Junction creation is unavailable on this host; the lexical and
        // plan-time rules are covered by the other tests.
        return;
    }

    // The root: a real workspace when planned, a junction out when started.
    let second = registry.storage_root().join("local").join("ws_2");
    std::fs::create_dir_all(&second).expect("ws_2");
    let (planned, swapped_root) = plan_session(
        &authority,
        json!({ "workspaceRoot": second.to_string_lossy() }),
    );
    assert_eq!(planned["plan"]["risk"], json!("allow"), "{planned}");
    std::fs::remove_dir(&second).expect("remove ws_2");
    assert!(junction(&second, outside.path()), "the second junction");

    for session_id in [swapped_cwd, swapped_root] {
        assert_eq!(
            start(&authority, json!({ "sessionId": session_id.clone(), "cols": 80, "rows": 24 }))["error"],
            json!("codevalanche_pty_no_authorized_plan"),
            "{session_id} started through a junction swapped in after its plan"
        );
    }
    // Refused plans are dropped, and nothing reached a host.
    assert!(authority.state.lock().unwrap().plans.is_empty());
    assert!(authority.state.lock().unwrap().sessions.is_empty());

    // A plan whose paths did not move still starts (it reaches the absent
    // host, which is how these tests see "the gate let it through").
    let (_, untouched) = plan_session(
        &authority,
        json!({ "workspaceRoot": workspace.to_string_lossy() }),
    );
    assert_eq!(
        start(&authority, json!({ "sessionId": untouched, "cols": 80, "rows": 24 }))["error"],
        json!("codevalanche_pty_native_unavailable")
    );
}

/// A loop calling `pty.plan` cannot grow the host's memory: at most
/// `MAX_RETAINED_PLANS` wait for a start, and the oldest one goes first.
#[test]
fn retained_plans_are_capped_and_the_oldest_is_dropped_first() {
    let profile = tempdir().expect("tempdir");
    let (authority, _registry, workspace) = contained_authority(profile.path());
    let request = json!({ "workspaceRoot": workspace.to_string_lossy() });
    let session_ids: Vec<String> = (0..MAX_RETAINED_PLANS * 3)
        .map(|_| plan_session(&authority, request.clone()).1)
        .collect();
    assert_eq!(authority.state.lock().unwrap().plans.len(), MAX_RETAINED_PLANS);

    let oldest = session_ids.first().expect("oldest").clone();
    assert_eq!(
        start(&authority, json!({ "sessionId": oldest, "cols": 80, "rows": 24 }))["error"],
        json!("codevalanche_pty_no_authorized_plan"),
        "a plan pushed out by the cap still authorized a start"
    );
    let newest = session_ids.last().expect("newest").clone();
    assert_eq!(
        start(&authority, json!({ "sessionId": newest, "cols": 80, "rows": 24 }))["error"],
        json!("codevalanche_pty_native_unavailable"),
        "the plan just made must still start"
    );
}

/// A plan nobody started within `RETAINED_PLAN_TTL` authorizes nothing,
/// and the next `pty.plan` sweeps it away.
#[test]
fn a_plan_that_waited_past_its_lifetime_starts_nothing_and_is_swept() {
    let profile = tempdir().expect("tempdir");
    let (authority, _registry, workspace) = contained_authority(profile.path());
    let request = json!({ "workspaceRoot": workspace.to_string_lossy() });
    let age = |authority: &PtyAuthorityImpl, session_id: &str| {
        let mut state = authority.state.lock().unwrap();
        let retained = state.plans.get_mut(session_id).expect("retained plan");
        retained.planned_at = std::time::Instant::now()
            .checked_sub(RETAINED_PLAN_TTL + Duration::from_secs(1))
            .expect("a clock old enough to age a plan");
    };

    let (_, stale) = plan_session(&authority, request.clone());
    age(&authority, &stale);
    assert_eq!(
        start(&authority, json!({ "sessionId": stale, "cols": 80, "rows": 24 }))["error"],
        json!("codevalanche_pty_no_authorized_plan"),
        "an expired plan started a shell"
    );
    assert!(authority.state.lock().unwrap().plans.is_empty(), "the expired plan was kept");

    let (_, forgotten) = plan_session(&authority, request.clone());
    age(&authority, &forgotten);
    let (_, fresh) = plan_session(&authority, request);
    let state = authority.state.lock().unwrap();
    assert!(!state.plans.contains_key(&forgotten), "an expired plan survived the next pty.plan");
    assert!(state.plans.contains_key(&fresh));
    assert_eq!(state.plans.len(), 1);
}
