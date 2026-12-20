//! n10 poarta finală (integrator, 15 Nov 2026): Maintainer's rule "a migration
//! never logs anyone out" (REGULI-MAINTAINER-ACOPERIRE row 19), guarded where the
//! store migrates. The module carries the integrator's `n10_reguli_` prefix
//! and the test the `n10_maintainer_rules_` one, so
//! `scripts/maintainer-rules-check.ps1` runs it.

use std::path::Path;

use rusqlite::Connection;
use serde_json::json;

use crate::schema;
use crate::{Store, StoreOptions};

/// What a signed-in profile keeps in the store: the session, the linked
/// accounts and the owner's settings, with their exact kind and revision.
const SIGNED_IN: &[(&str, &str, &str, &str, i64)] = &[
    ("account", "session", "session.v1", r#"{"signed_in":true,"accountRef":"acct-1","lastOnlineAuthAt":"2026-11-01T10:00:00.000Z"}"#, 7),
    ("accounts", "linked", "accounts.v2", r#"{"claude":{"signedIn":true},"codex":{"signedIn":true},"gemini":{"signedIn":true}}"#, 3),
    ("settings", "desktop", "settings.v1", r#"{"theme":"dark","language":"auto"}"#, 12),
];

fn documents(path: &Path) -> Vec<(String, String, String, String, i64)> {
    let c = Connection::open(path).unwrap();
    let mut statement = c.prepare("SELECT domain, key, kind, body, revision FROM documents ORDER BY domain, key").unwrap();
    statement
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// Rule: a migration never logs the owner out or loses their data. From
/// every version a build ever left a database at, opening it with this
/// build migrates to the newest version and keeps the session, the linked
/// accounts and the settings byte for byte, with no new sign-in needed.
#[test]
fn n10_maintainer_rules_migrations_never_log_the_owner_out() {
    let versions = schema::migration_versions();
    assert_eq!(*versions.last().unwrap(), schema::LATEST_VERSION);
    for &start in versions.iter().filter(|&&v| v < schema::LATEST_VERSION) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("codevalanche.db");
        let mut c = Connection::open(&path).unwrap();
        schema::migrate_through(&mut c, Some(start)).unwrap();
        for (domain, key, kind, body, revision) in SIGNED_IN {
            c.execute(
                "INSERT INTO documents (domain, key, kind, body, revision, updated_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, 1)",
                rusqlite::params![domain, key, kind, body, revision],
            )
            .unwrap();
        }
        drop(c);
        let before = documents(&path);
        let (store, report) = Store::open(&path, StoreOptions { backup_interval: None, ..StoreOptions::default() }).unwrap();
        assert!(report.migration_hold.is_none(), "from {start}: {report:?}");
        assert_eq!(report.schema_version, schema::LATEST_VERSION, "from {start}: migrated to the newest");
        let session = store.get_document("account", "session").unwrap().unwrap_or_else(|| panic!("from {start}: signed out"));
        assert_eq!(session.body, json!({"signed_in": true, "accountRef": "acct-1", "lastOnlineAuthAt": "2026-11-01T10:00:00.000Z"}), "from {start}");
        drop(store);
        assert_eq!(documents(&path), before, "from {start}: every document as it was");
    }
}

/// The same rule, in the migrations themselves: none of them changes,
/// deletes or recreates the documents where the session lives (only the
/// first one creates the table).
#[test]
fn n10_maintainer_rules_no_migration_touches_the_session_documents() {
    for migration in schema::MIGRATIONS.iter().skip(1) {
        for sql in std::iter::once(migration.sql).chain(migration.steps.iter().copied()) {
            let sql = sql.to_lowercase();
            for touch in ["delete from documents", "update documents", "drop table documents", "alter table documents", "insert or replace into documents", "replace into documents"] {
                assert!(!sql.contains(touch), "migration {} ({}) does `{touch}`", migration.version, migration.name);
            }
        }
    }
}

/// n10 Z9-p10: `scripts/maintainer-rules-check.ps1` runs each migration test by
/// its full name (`--exact`, red on 0 tests), and each name it gives is a
/// test that exists, so a rename cannot leave the rule unchecked.
#[test]
fn n10_reguli_the_rules_script_runs_the_migration_tests_by_exact_name() {
    let rust = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let script = std::fs::read_to_string(rust.join("../../../scripts/maintainer-rules-check.ps1")).unwrap();
    assert!(script.contains("-- $test --exact") && script.contains("ran 0 tests"), "Run-Exact filters by exact name and fails on 0 tests");
    for (crate_dir, source, path) in [
        ("codevalanche-store", "src/n10_reguli_tests.rs", "n10_reguli_tests::n10_maintainer_rules_migrations_never_log_the_owner_out"),
        ("codevalanche-store", "src/n10_reguli_tests.rs", "n10_reguli_tests::n10_maintainer_rules_no_migration_touches_the_session_documents"),
        ("codevalanche-account-credential-authority", "src/lib.rs", "tests::n10_reguli_n10_maintainer_rules_vault_migration_keeps_the_sign_in"),
    ] {
        let step = script.lines().find(|l| l.starts_with("Run-Exact ") && l.ends_with(&format!("'{crate_dir}' '{path}'")));
        assert!(step.is_some(), "the script runs {crate_dir} {path} by exact name");
        let name = path.rsplit("::").next().unwrap();
        let code = std::fs::read_to_string(rust.join(crate_dir).join(source)).unwrap();
        assert!(code.contains(&format!("fn {name}()")), "{crate_dir}/{source} has the test {name}");
    }
}
