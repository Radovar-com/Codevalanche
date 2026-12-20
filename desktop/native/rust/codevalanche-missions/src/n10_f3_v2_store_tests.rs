//! F3-V2 F2: a project whose saved settings cannot be read is never
//! rewritten with defaults (the schema already limits lifecycle to known words). A change to other fields keeps the saved
//! text as it is; a change to the unreadable part itself is refused.
use crate::store_tests::{open, project};
use crate::*;

const WS: &str = "ws_f3v2";

fn raw(store: &MissionsStore) -> (String, String, i64) {
    store
        .transaction(|conn, _| {
            Ok(conn.query_row(
                "SELECT settings, lifecycle, revision FROM missions_projects WHERE workspace_id=?1",
                [WS],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?)
        })
        .unwrap()
}

fn damage(store: &MissionsStore) {
    store
        .transaction(|conn, _| {
            conn.execute("UPDATE missions_projects SET settings=?2 WHERE workspace_id=?1", [WS, BROKEN])?;
            Ok(())
        })
        .unwrap();
}

// The schema only accepts valid JSON, so "unreadable" is JSON this app's
// Settings cannot take (a wrong type, as an older or damaged copy can hold).
const BROKEN: &str = "{\"goal\":5,\"useWorktrees\":\"yes\"}";

#[test]
fn n10_f3_v2_unreadable_settings_survive_a_change_to_other_fields() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project(WS)).unwrap();
    damage(&store);
    store.update_project(WS, |p| { p.coordinator_run_id = Some("run_x".into()); Ok(()) }).unwrap();
    let (settings, _, _) = raw(&store);
    assert_eq!(settings, BROKEN, "the saved settings text is kept, never replaced by defaults");
    assert_eq!(store.project(WS).unwrap().unwrap().coordinator_run_id.as_deref(), Some("run_x"));
}

#[test]
fn n10_f3_v2_a_change_to_unreadable_settings_is_refused_and_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project(WS)).unwrap();
    damage(&store);
    let before = raw(&store);
    let refused = store.update_project(WS, |p| { p.settings.goal = "Other".into(); Ok(()) }).unwrap_err();
    assert_eq!(refused.code, "projects_settings_unreadable");
    assert_eq!(raw(&store), before);
}

#[test]
fn n10_f3_v2_coordinator_view_advance_never_rewrites_unreadable_columns() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project(WS)).unwrap();
    damage(&store);
    let (_, _, revision) = raw(&store);
    store.advance_coordinator_view(WS).unwrap();
    let (settings, _, after) = raw(&store);
    assert_eq!(settings, BROKEN);
    assert_eq!(after, revision + 1);
}

/// A newer app may allow a lifecycle word this one does not know (its table
/// keeps the newer CHECK after a downgrade). It is kept, and a change to the
/// lifecycle itself is refused, never replaced by "active".
#[test]
fn n10_f3_v2_unknown_lifecycle_is_kept_and_a_change_to_it_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project(WS)).unwrap();
    store
        .transaction(|conn, _| {
            conn.execute_batch("PRAGMA ignore_check_constraints = ON")?;
            conn.execute("UPDATE missions_projects SET lifecycle='paused_by_newer_app' WHERE workspace_id=?1", [WS])?;
            conn.execute_batch("PRAGMA ignore_check_constraints = OFF")?;
            Ok(())
        })
        .unwrap();
    store.update_project(WS, |p| { p.settings.goal = "Still readable".into(); Ok(()) }).unwrap();
    let (settings, lifecycle, _) = raw(&store);
    assert_eq!(lifecycle, "paused_by_newer_app");
    assert!(settings.contains("Still readable"), "readable settings still change: {settings}");
    let before = raw(&store);
    let refused = store.update_project(WS, |p| { p.lifecycle = Lifecycle::Archived; Ok(()) }).unwrap_err();
    assert_eq!(refused.code, "projects_settings_unreadable");
    assert_eq!(raw(&store), before);
}
